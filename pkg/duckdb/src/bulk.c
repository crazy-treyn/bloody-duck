// Copy little-endian Arrow column buffers into one reusable DuckDB chunk.
// The collection owns the staged rows. No Blood data is borrowed on return.
#define DUCKDB_V2_API_ALLOW_UNSTABLE 1
#include "duckdb/duckdb_v2.h"
#include <stdlib.h>
#include <string.h>

#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "Arrow bulk ingestion requires little-endian vectors"
#endif

typedef struct {
    duckdb_v2_column_data_collection_handle collection;
    duckdb_v2_column_data_collection_append_state_handle append;
    duckdb_v2_data_chunk_handle chunk;
    idx_t capacity, count;
    size_t width, next;
    bool sealed;
    int32_t types[];
} bulk_writer;

// DECIMAL carries its precision and scale in the second and third bytes.
// All other public type codes are just the pinned DuckDB logical type id.
static bool bulk_decimal(int32_t type) {
    return (type & 255) == DUCKDB_V2_LOGICAL_TYPE_ID_DECIMAL;
}

static bool bulk_binary_type(int32_t type) {
    return type == DUCKDB_V2_LOGICAL_TYPE_ID_VARCHAR || type == DUCKDB_V2_LOGICAL_TYPE_ID_BLOB;
}

static size_t bulk_stride(int32_t type) {
    if (bulk_decimal(type)) {
        uint32_t precision = ((uint32_t)type >> 8) & 255, scale = (uint32_t)type >> 16;
        return precision && precision <= 38 && scale <= precision ? 16 : 0;
    }
    switch (type) {
    case DUCKDB_V2_LOGICAL_TYPE_ID_BOOLEAN: // packed on input, expanded in DuckDB
    case DUCKDB_V2_LOGICAL_TYPE_ID_TINYINT:
    case DUCKDB_V2_LOGICAL_TYPE_ID_UTINYINT: return 1;
    case DUCKDB_V2_LOGICAL_TYPE_ID_SMALLINT:
    case DUCKDB_V2_LOGICAL_TYPE_ID_USMALLINT: return 2;
    case DUCKDB_V2_LOGICAL_TYPE_ID_DATE:
    case DUCKDB_V2_LOGICAL_TYPE_ID_INTEGER:
    case DUCKDB_V2_LOGICAL_TYPE_ID_UINTEGER:
    case DUCKDB_V2_LOGICAL_TYPE_ID_FLOAT: return 4;
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME_NS:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_SEC:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_MS:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_NS:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_TZ:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_TZ_NS:
    case DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT:
    case DUCKDB_V2_LOGICAL_TYPE_ID_UBIGINT:
    case DUCKDB_V2_LOGICAL_TYPE_ID_DOUBLE: return 8;
    default: return 0;
    }
}

static DUCKDB_V2_ERROR bulk_type(duckdb_v2_factory_handle factory, int32_t type,
                                  duckdb_v2_logical_type_handle *out, duckdb_v2_error_info_handle *err) {
    if (!bulk_decimal(type))
        return duckdb_v2_factory_create_type_from_id(factory, (DUCKDB_V2_LOGICAL_TYPE_ID)type, NULL, NULL, 0, out, err);
    duckdb_v2_value_handle args[2] = {NULL, NULL};
    DUCKDB_V2_ERROR code = duckdb_v2_value_create_utinyint(factory, (type >> 8) & 255, &args[0], err);
    if (!code) code = duckdb_v2_value_create_utinyint(factory, type >> 16, &args[1], err);
    if (!code) code = duckdb_v2_factory_create_type_from_id(factory, DUCKDB_V2_LOGICAL_TYPE_ID_DECIMAL,
                                                            NULL, args, 2, out, err);
    if (args[0]) duckdb_v2_value_destroy(&args[0]);
    if (args[1]) duckdb_v2_value_destroy(&args[1]);
    return code;
}

void bloodduck_bulk_close(bulk_writer *b) {
    if (!b) return;
    if (b->append) duckdb_v2_column_data_collection_append_state_destroy(&b->append);
    if (b->chunk) duckdb_v2_data_chunk_destroy(&b->chunk);
    if (b->collection) duckdb_v2_column_data_collection_destroy(&b->collection);
    free(b);
}

int32_t bloodduck_bulk_create(duckdb_v2_factory_handle factory, const int32_t *type_ids, size_t width,
                              bulk_writer **out, uint64_t *capacity, duckdb_v2_error_info_handle *err) {
    if (out) *out = NULL;
    if (capacity) *capacity = 0;
    if (!out || !capacity || !factory || !type_ids || !width || width > 65535) return -2;
    for (size_t i = 0; i < width; ++i)
        if (!bulk_stride(type_ids[i]) && !bulk_binary_type(type_ids[i])) return -2;

    bulk_writer *b = calloc(1, sizeof(*b) + width * sizeof(*type_ids));
    if (!b) return -1;
    b->width = width;
    memcpy(b->types, type_ids, width * sizeof(*type_ids));
    duckdb_v2_logical_type_handle *types = calloc(width, sizeof(*types));
    if (!types) {
        free(b);
        return -1;
    }
    DUCKDB_V2_ERROR code = DUCKDB_V2_ERROR_NONE;
    for (size_t i = 0; i < width && !code; ++i)
        code = bulk_type(factory, type_ids[i], &types[i], err);
    if (!code) code = duckdb_v2_column_data_collection_create(factory, types, width, &b->collection, err);
    if (!code) code = duckdb_v2_data_chunk_create(factory, types, width, &b->chunk, err);
    if (!code) code = duckdb_v2_data_chunk_get_capacity(b->chunk, &b->capacity, err);
    if (!code) code = duckdb_v2_column_data_collection_append_state_create(b->collection, &b->append, err);
    for (size_t i = 0; i < width; ++i)
        if (types[i]) duckdb_v2_logical_type_destroy(&types[i]);
    free(types);
    if (code || !b->capacity) {
        bloodduck_bulk_close(b);
        return code ? (int32_t)code : -4;
    }
    *out = b;
    *capacity = b->capacity;
    return 0;
}

// count is nonzero. Avoid multiplying a caller-supplied byte length by 8.
static bool bulk_bits_fit(uint64_t offset, uint64_t count, size_t bytes) {
    return offset <= UINT64_MAX - count && ((offset + count - 1) >> 3) < bytes;
}

// Both bitmaps are LSB-first. A sliced final byte may have no following byte.
static void bulk_validity(uint64_t *mask, const uint8_t *src, uint64_t offset, uint64_t count) {
    uint8_t *dest = (uint8_t *)mask;
    src += offset >> 3;
    unsigned shift = offset & 7;
    size_t bytes = (count + 7) >> 3;
    if (!shift) {
        memcpy(dest, src, bytes);
    } else {
        size_t source_bytes = (shift + count + 7) >> 3;
        for (size_t i = 0; i < bytes; ++i) {
            dest[i] = src[i] >> shift;
            if (i + 1 < source_bytes) dest[i] |= (uint8_t)(src[i + 1] << (8 - shift));
        }
    }
    // DuckDB expects unused bits to remain valid.
    if (count & 7) dest[bytes - 1] |= (uint8_t)(0xffu << (count & 7));
}

static bool bulk_accepts(const bulk_writer *b, uint64_t col, int32_t type, uint64_t count,
                         const uint8_t *validity, size_t valid_len, uint64_t valid_offset) {
    if (!b || b->sealed || col >= b->width || col != b->next || type != b->types[col] ||
        !count || count > b->capacity || (col && count != b->count) || valid_len > PTRDIFF_MAX)
        return false;
    return !valid_len || (validity && bulk_bits_fit(valid_offset, count, valid_len));
}

static bool bulk_present(const uint8_t *validity, uint64_t bit) {
    return !validity || ((validity[bit >> 3] >> (bit & 7)) & 1);
}

// Validate all local input before starting a write so callers can retry it.
// Once started, any DuckDB error may have partially mutated the batch.
static DUCKDB_V2_ERROR bulk_begin(bulk_writer *b, uint64_t count, const uint8_t *validity, uint64_t valid_offset,
                                   duckdb_v2_vector_handle *vector, duckdb_v2_error_info_handle *err) {
    b->sealed = true;
    DUCKDB_V2_ERROR code = duckdb_v2_data_chunk_get_vector(b->chunk, b->next, vector, err);
    if (!code) code = duckdb_v2_vector_set_size(*vector, count, err);
    if (!code && validity) {
        uint64_t *mask;
        code = duckdb_v2_vector_flat_get_validity_mutable(*vector, &mask, err);
        if (!code) bulk_validity(mask, validity, valid_offset, count);
    }
    return code;
}

static int32_t bulk_finish(bulk_writer *b, uint64_t count, duckdb_v2_error_info_handle *err) {
    b->count = count;
    if (++b->next == b->width) {
        DUCKDB_V2_ERROR code = duckdb_v2_column_data_collection_append(b->collection, b->append, b->chunk, err);
        if (!code) code = duckdb_v2_data_chunk_clear(b->chunk, err);
        if (code) return (int32_t)code;
        b->next = 0;
    }
    b->sealed = false;
    return 0;
}

static bool bulk_values_fit(int32_t type, const uint8_t *src, uint64_t count,
                            const uint8_t *validity, uint64_t valid_offset) {
    if (bulk_decimal(type)) {
        // 10^38 fits in signed 128 bits. Compare directly to avoid negating INT128_MIN.
        __int128 bound = 1;
        uint8_t precision = (type >> 8) & 255;
        for (uint8_t i = 0; i < precision; ++i) bound *= 10;
        for (uint64_t i = 0; i < count; ++i) {
            if (!bulk_present(validity, valid_offset + i)) continue;
            __int128 value;
            memcpy(&value, src + i * 16, sizeof(value));
            if (value <= -bound || value >= bound) return false;
        }
        return true;
    }
    if (type == DUCKDB_V2_LOGICAL_TYPE_ID_DATE) {
        for (uint64_t i = 0; i < count; ++i) {
            if (!bulk_present(validity, valid_offset + i)) continue;
            int32_t days;
            memcpy(&days, src + i * 4, sizeof(days));
            if (days == INT32_MIN) return false;
        }
        return true;
    }
    int64_t limit;
    bool timestamp = false;
    switch (type) {
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME: limit = INT64_C(86400000000); break;
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME_NS: limit = INT64_C(86400000000000); break;
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_SEC: limit = INT64_MAX / 1000000; timestamp = true; break;
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_MS: limit = INT64_MAX / 1000; timestamp = true; break;
    default: return true;
    }
    for (uint64_t i = 0; i < count; ++i) {
        if (!bulk_present(validity, valid_offset + i)) continue;
        int64_t value;
        memcpy(&value, src + i * 8, sizeof(value));
        if (timestamp && (value == INT64_MAX || value == -INT64_MAX)) continue;
        if (value < (timestamp ? -limit : 0) || value > limit) return false;
    }
    return true;
}

int32_t bloodduck_bulk_write(bulk_writer *b, uint64_t col, int32_t type_id, uint64_t count,
                             const uint8_t *values, size_t value_len, uint64_t value_offset,
                             const uint8_t *validity, size_t valid_len, uint64_t valid_offset,
                             duckdb_v2_error_info_handle *err) {
    if (!bulk_accepts(b, col, type_id, count, validity, valid_len, valid_offset) ||
        !values || value_len > PTRDIFF_MAX) return -2;
    if (!valid_len) validity = NULL;
    size_t stride = bulk_stride(type_id);
    if (!stride) return -2;
    bool packed = type_id == DUCKDB_V2_LOGICAL_TYPE_ID_BOOLEAN;
    if (packed) {
        if (!bulk_bits_fit(value_offset, count, value_len)) return -2;
    } else {
        size_t elements = value_len / stride;
        if (value_offset > elements || count > elements - value_offset) return -2;
        values += value_offset * stride;
        if (!bulk_values_fit(type_id, values, count, validity, valid_offset)) return -2;
    }

    duckdb_v2_vector_handle vector;
    void *data;
    DUCKDB_V2_ERROR code = bulk_begin(b, count, validity, valid_offset, &vector, err);
    if (!code) code = duckdb_v2_vector_get_data_mutable(vector, &data, err);
    if (code) return (int32_t)code;
    if (packed) {
        bool *out = data;
        for (uint64_t i = 0; i < count; ++i) {
            uint64_t bit = value_offset + i;
            out[i] = (values[bit >> 3] >> (bit & 7)) & 1;
        }
    } else if (bulk_decimal(type_id)) {
        // On little-endian targets the low bytes of a checked signed integer
        // are its exact representation in the narrower native decimal vector.
        uint8_t precision = (type_id >> 8) & 255;
        size_t width = precision <= 4 ? 2 : precision <= 9 ? 4 : precision <= 18 ? 8 : 16;
        for (uint64_t i = 0; i < count; ++i)
            memcpy((uint8_t *)data + i * width, values + i * 16, width);
    } else {
        memcpy(data, values, count * stride);
    }
    return bulk_finish(b, count, err);
}

// Offsets can be unaligned. Negative signed offsets become large unsigned
// indices and are rejected by the data length check (at most PTRDIFF_MAX).
static uint64_t bulk_offset(const uint8_t *src, bool large, uint64_t index) {
    if (large) {
        int64_t value;
        memcpy(&value, src + index * 8, 8);
        return (uint64_t)value;
    }
    int32_t value;
    memcpy(&value, src + index * 4, 4);
    return (uint64_t)value;
}

int32_t bloodduck_bulk_binary(bulk_writer *b, uint64_t col, int32_t type_id, uint64_t count,
                              const uint8_t *offsets, size_t offsets_len, bool large, uint64_t offset,
                              const uint8_t *data, size_t data_len, const uint8_t *validity, size_t valid_len,
                              uint64_t valid_offset, duckdb_v2_error_info_handle *err) {
    if (!bulk_accepts(b, col, type_id, count, validity, valid_len, valid_offset) || !bulk_binary_type(type_id) ||
        !offsets || offsets_len > PTRDIFF_MAX || data_len > PTRDIFF_MAX || (data_len && !data)) return -2;
    if (!valid_len) validity = NULL;
    size_t entries = offsets_len / (large ? 8 : 4);
    if (offset >= entries || count >= entries - offset) return -2; // count + 1 offsets
    uint64_t start = bulk_offset(offsets, large, offset);
    if (start > data_len) return -2;
    // Monotonic offsets bound the total out-of-line allocation by data_len.
    size_t heap_size = 0;
    for (uint64_t i = 0; i < count; ++i) {
        uint64_t end = bulk_offset(offsets, large, offset + i + 1);
        if (end < start || end > data_len) return -2;
        if (end > start && bulk_present(validity, valid_offset + i)) {
            size_t len = end - start;
            if (len > UINT32_MAX) return -2;
            if (type_id == DUCKDB_V2_LOGICAL_TYPE_ID_VARCHAR) {
                duckdb_v2_str view = {(const char *)data + start, len};
                if (duckdb_v2_validate_utf8(&view, NULL)) return -2;
            }
            if (len > DUCKDB_V2_BYTES_INLINE_LENGTH) heap_size += len;
        }
        start = end;
    }

    duckdb_v2_vector_handle vector;
    uint8_t *heap = NULL;
    void *storage;
    DUCKDB_V2_ERROR code = bulk_begin(b, count, validity, valid_offset, &vector, err);
    if (!code && heap_size) {
        duckdb_v2_arena_handle arena;
        code = duckdb_v2_vector_get_arena(vector, &arena, err);
        if (!code) code = duckdb_v2_arena_allocate(arena, heap_size, &heap, err);
    }
    if (!code) code = duckdb_v2_vector_get_data_mutable(vector, &storage, err);
    if (code) return (int32_t)code;
    duckdb_v2_bytes *out = storage;
    memset(out, 0, count * sizeof(*out));
    start = bulk_offset(offsets, large, offset);
    for (uint64_t i = 0; i < count; ++i) {
        uint64_t end = bulk_offset(offsets, large, offset + i + 1);
        if (end > start && bulk_present(validity, valid_offset + i)) {
            size_t len = end - start;
            if (len <= DUCKDB_V2_BYTES_INLINE_LENGTH) {
                out[i].value.inlined.length = (uint32_t)len;
                memcpy(out[i].value.inlined.inlined, data + start, len);
            } else {
                out[i].value.pointer.length = (uint32_t)len;
                memcpy(out[i].value.pointer.prefix, data + start, sizeof(out[i].value.pointer.prefix));
                memcpy(heap, data + start, len);
                out[i].value.pointer.ptr = (char *)heap;
                heap += len;
            }
        }
        start = end;
    }
    return bulk_finish(b, count, err);
}

int32_t bloodduck_bulk_i64(bulk_writer *b, uint64_t col, const int64_t *values, size_t n,
                           duckdb_v2_error_info_handle *err) {
    if (n > SIZE_MAX / sizeof(*values)) return -2;
    return bloodduck_bulk_write(b, col, DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT, n, (const uint8_t *)values,
                                n * sizeof(*values), 0, NULL, 0, 0, err);
}

int32_t bloodduck_bulk_f64(bulk_writer *b, uint64_t col, const double *values, size_t n,
                           duckdb_v2_error_info_handle *err) {
    if (n > SIZE_MAX / sizeof(*values)) return -2;
    return bloodduck_bulk_write(b, col, DUCKDB_V2_LOGICAL_TYPE_ID_DOUBLE, n, (const uint8_t *)values,
                                n * sizeof(*values), 0, NULL, 0, 0, err);
}

int32_t bloodduck_bulk_bind(bulk_writer *b, duckdb_v2_sql_statement_handle stmt,
                            duckdb_v2_error_info_handle *err) {
    if (!b || !stmt || b->sealed || b->next) return -2;
    const duckdb_v2_identifier_t name = {"__blood_input", sizeof("__blood_input") - 1};
    // The statement, its copies and all derived results borrow the collection.
    // The caller closes those objects before closing this writer.
    DUCKDB_V2_ERROR code = duckdb_v2_statement_add_collection(stmt, &name, b->collection, NULL, 0, err);
    if (!code) b->sealed = true;
    return (int32_t)code;
}
