#define DUCKDB_V2_API_ALLOW_UNSTABLE 1
#include "duckdb/duckdb_v2.h"
#include <stdlib.h>
#include <string.h>

#define CHECK(call) do { int32_t status = (call); if (status) return status; } while (0)

typedef struct {
    duckdb_v2_vector_handle vector;
    duckdb_v2_vector_view view;
    DUCKDB_V2_LOGICAL_TYPE_ID type;
    duckdb_v2_identifier_t name;
    duckdb_v2_logical_type_handle logical; // borrowed from the schema
    uint8_t precision, scale;
} column;

typedef struct {
    duckdb_v2_schema_handle schema;
    duckdb_v2_data_chunk_handle chunk;
    bool prefetched;
    idx_t width;
    idx_t length;
    column *columns;
} batch;

void bloodduck_batch_free(batch *b) {
    if (!b) return;
    if (b->chunk) duckdb_v2_data_chunk_destroy(&b->chunk);
    if (b->schema) duckdb_v2_schema_destroy(&b->schema);
    free(b->columns);
    free(b);
}

static int32_t decimal_param(duckdb_v2_logical_type_handle type, idx_t index, uint8_t *out,
                             duckdb_v2_error_info_handle *err) {
    duckdb_v2_identifier_t name;
    duckdb_v2_value_handle value = NULL;
    CHECK(duckdb_v2_logical_type_get_param(type, index, &name, &value, err));
    int32_t code = duckdb_v2_value_get_utinyint(value, out, err);
    duckdb_v2_value_destroy(&value);
    return code;
}

static int32_t init_schema(batch *b, duckdb_v2_result_handle result, duckdb_v2_error_info_handle *err) {
    // DuckDB 2.0.1 returns from execute while a SET still runs on an engine
    // thread, writing settings that parsing, binding and type creation read
    // without a lock. Only a SELECT streams. DuckDB runs anything else to its end
    // before the first chunk, so fetch that chunk here to leave nothing in flight.
    // Callers without a cursor drain the result in the same call. A dynamic PIVOT
    // also binds its columns here. Keep the chunk so that next_batch exposes it.
    DUCKDB_V2_STATEMENT_TYPE type;
    CHECK(duckdb_v2_result_get_statement_type(result, &type, err));
    if (type != DUCKDB_V2_STATEMENT_TYPE_SELECT) {
        CHECK(duckdb_v2_result_fetch_chunk(result, &b->chunk, err));
        b->prefetched = true;
    }
    CHECK(duckdb_v2_result_get_schema(result, &b->schema, err));
    CHECK(duckdb_v2_schema_get_count(b->schema, &b->width, err));
    b->columns = calloc(b->width, sizeof(column));
    if (!b->columns && b->width) return -1;
    for (idx_t i = 0; i < b->width; ++i) {
        column *c = &b->columns[i];
        CHECK(duckdb_v2_schema_get_field(b->schema, i, &c->name, &c->logical, err));
        CHECK(duckdb_v2_logical_type_get_id(c->logical, &c->type, err));
        if (c->type == DUCKDB_V2_LOGICAL_TYPE_ID_DECIMAL) {
            CHECK(decimal_param(c->logical, 0, &c->precision, err));
            CHECK(decimal_param(c->logical, 1, &c->scale, err));
            if (!c->precision || c->precision > 38 || c->scale > c->precision) return -4;
        }
    }
    return 0;
}

int32_t bloodduck_batch_create(duckdb_v2_result_handle result, batch **out, idx_t *width,
                               duckdb_v2_error_info_handle *err) {
    batch *b = calloc(1, sizeof(*b));
    if (!b) return -1;
    int32_t status = init_schema(b, result, err);
    if (status) { bloodduck_batch_free(b); return status; }
    *out = b;
    *width = b->width;
    return 0;
}

int32_t bloodduck_column_type(batch *b, idx_t col, uint8_t *dest, size_t cap,
                              idx_t *length, duckdb_v2_error_info_handle *err) {
    if (col >= b->width) return -2;
    return duckdb_v2_logical_type_to_text(b->columns[col].logical, cap ? (char *)dest : NULL, cap, length, err);
}

idx_t bloodduck_name(batch *b, idx_t col, uint8_t *dest, size_t cap) {
    duckdb_v2_identifier_t s = b->columns[col].name;
    if (s.len && s.len <= cap) memcpy(dest, s.ptr, s.len);
    return s.len;
}

static int32_t init_views(batch *b, idx_t n, duckdb_v2_error_info_handle *err) {
    // get_view can flatten a dictionary's child in place, invalidating views
    // borrowed from aliases in earlier columns. Finish all such mutations
    // before retaining any pointers. The vector handles live with the chunk.
    for (idx_t i = 0; i < b->width; ++i) {
        column *c = &b->columns[i];
        DUCKDB_V2_VECTOR_TYPE encoding;
        CHECK(duckdb_v2_data_chunk_get_vector(b->chunk, i, &c->vector, err));
        CHECK(duckdb_v2_vector_get_vector_type(c->vector, &encoding, err));
        if (encoding == DUCKDB_V2_VECTOR_TYPE_OTHER) {
            CHECK(duckdb_v2_vector_flatten(c->vector, err));
        } else if (encoding == DUCKDB_V2_VECTOR_TYPE_DICTIONARY) {
            duckdb_v2_vector_view discarded;
            CHECK(duckdb_v2_vector_get_view(c->vector, &discarded, err));
        }
    }
    for (idx_t i = 0; i < b->width; ++i) {
        column *c = &b->columns[i];
        CHECK(duckdb_v2_vector_get_view(c->vector, &c->view, err));
        if (c->view.count != n) return -4;
    }
    return 0;
}

int32_t bloodduck_next_batch(batch *b, duckdb_v2_result_handle result, idx_t *rows,
                              duckdb_v2_error_info_handle *err) {
    *rows = b->length = 0;
    idx_t n, capacity;
    // Only a null handle marks the end of a result.
    do {
        if (b->prefetched) {
            b->prefetched = false;
        } else {
            if (b->chunk) duckdb_v2_data_chunk_destroy(&b->chunk);
            CHECK(duckdb_v2_result_fetch_chunk(result, &b->chunk, err));
        }
        if (!b->chunk) return 0;
        CHECK(duckdb_v2_data_chunk_get_size(b->chunk, &n, err));
    } while (!n);
    CHECK(duckdb_v2_data_chunk_get_capacity(b->chunk, &capacity, err));
    if (n > capacity || n > SIZE_MAX / sizeof(duckdb_v2_bytes)) return -4;
    CHECK(init_views(b, n, err));
    *rows = b->length = n;
    return 0;
}

// The selection indexes the physical child and can exceed the logical row
// count. Both validity and data must use that same physical index.
static inline bool valid(duckdb_v2_vector_view v, idx_t i) {
    return !v.validity || ((v.validity[i / 64] >> (i % 64)) & 1);
}

// The caller validates indices. Never expose a borrowed buffer outside the cursor.
int32_t bloodduck_read(batch *b, idx_t col, idx_t row, int64_t *si, uint64_t *ui, double *fp) {
    if (col >= b->width || row >= b->length) return -1;
    column *c = &b->columns[col];
    duckdb_v2_vector_view v = c->view;
    idx_t i = v.sel ? v.sel[row] : row;
    if (!valid(v, i)) return 0;
#define GET(T) (((const T *)v.data)[i])
    switch (c->type) {
    case DUCKDB_V2_LOGICAL_TYPE_ID_SQLNULL: return 0;
    case DUCKDB_V2_LOGICAL_TYPE_ID_BOOLEAN: *si = GET(bool); return 1;
    case DUCKDB_V2_LOGICAL_TYPE_ID_TINYINT: *si = GET(int8_t); return 2;
    case DUCKDB_V2_LOGICAL_TYPE_ID_SMALLINT: *si = GET(int16_t); return 2;
    case DUCKDB_V2_LOGICAL_TYPE_ID_INTEGER: *si = GET(int32_t); return 2;
    case DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT: *si = GET(int64_t); return 2;
    case DUCKDB_V2_LOGICAL_TYPE_ID_UTINYINT: *ui = GET(uint8_t); return 3;
    case DUCKDB_V2_LOGICAL_TYPE_ID_USMALLINT: *ui = GET(uint16_t); return 3;
    case DUCKDB_V2_LOGICAL_TYPE_ID_UINTEGER: *ui = GET(uint32_t); return 3;
    case DUCKDB_V2_LOGICAL_TYPE_ID_UBIGINT: *ui = GET(uint64_t); return 3;
    case DUCKDB_V2_LOGICAL_TYPE_ID_FLOAT: *fp = GET(float); return 4;
    case DUCKDB_V2_LOGICAL_TYPE_ID_DOUBLE: *fp = GET(double); return 4;
    case DUCKDB_V2_LOGICAL_TYPE_ID_VARCHAR:
    case DUCKDB_V2_LOGICAL_TYPE_ID_BLOB:
        *ui = GET(duckdb_v2_bytes).value.inlined.length;
        return c->type == DUCKDB_V2_LOGICAL_TYPE_ID_VARCHAR ? 5 : 6;
    default: return -1;
    }
#undef GET
}

void bloodduck_copy_bytes(batch *b, idx_t col, idx_t row, uint8_t *dest, size_t len) {
    duckdb_v2_vector_view v = b->columns[col].view;
    const duckdb_v2_bytes *s = (const duckdb_v2_bytes *)v.data + (v.sel ? v.sel[row] : row);
    if (len) memcpy(dest, len <= sizeof(s->value.inlined.inlined) ? s->value.inlined.inlined : s->value.pointer.ptr, len);
}

// Read an entire BIGINT vector with one boundary crossing. Summation is exact
// in 128 bits for a DuckDB chunk. The Blood caller receives a checked i64.
int32_t bloodduck_sum(batch *b, idx_t col, int64_t *out) {
    if (!b->length || col >= b->width || b->columns[col].type != DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT) return -1;
    duckdb_v2_vector_view v = b->columns[col].view;
    const int64_t *values = v.data;
    __int128 sum = 0;
    for (idx_t row = 0; row < b->length; ++row) {
        idx_t i = v.sel ? v.sel[row] : row;
        if (valid(v, i)) sum += values[i];
    }
    if (sum > INT64_MAX || sum < INT64_MIN) return -2;
    *out = (int64_t)sum;
    return 0;
}

// Copy into a reusable application buffer only on request. Validate all nulls
// before touching the destination so a rejected column leaves it unchanged.
int32_t bloodduck_copy_i64(batch *b, idx_t col, int64_t *out, size_t capacity) {
    if (!b->length || col >= b->width || b->columns[col].type != DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT)
        return -1;
    duckdb_v2_vector_view v = b->columns[col].view;
    if (capacity < v.count) return -2;
    if (v.validity) {
        for (idx_t i = 0; i < v.count; i++)
            if (!valid(v, v.sel ? v.sel[i] : i)) return -3;
    }
    const int64_t *values = v.data;
    if (v.sel) {
        for (idx_t i = 0; i < v.count; i++) out[i] = values[v.sel[i]];
    } else {
        memcpy(out, values, sizeof(*out) * v.count);
    }
    return 0;
}

// The common read path already checked bounds, validity and selection.
// Extra scalar types need more room than the primitive read's result slots.
// Return native type ids to match the cases in values.blood.
int32_t bloodduck_read_extra(batch *b, idx_t col, idx_t row, int64_t *signed_word, uint64_t *lower,
                             uint64_t *upper, int32_t *a, int32_t *z) {
    if (col >= b->width || row >= b->length) return -1;
    column *c = &b->columns[col];
    duckdb_v2_vector_view v = c->view;
    idx_t i = v.sel ? v.sel[row] : row;
    if (!valid(v, i)) return 0;
#define GET(T) (((const T *)v.data)[i])
    switch (c->type) {
    case DUCKDB_V2_LOGICAL_TYPE_ID_DATE:
        *a = GET(int32_t);
        break;
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME_NS:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_SEC:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_MS:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_NS:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_TZ:
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_TZ_NS:
        *signed_word = GET(int64_t);
        break;
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME_TZ: {
        uint64_t packed = GET(uint64_t);
        *signed_word = (int64_t)(packed >> 24);
        *a = 57599 - (int32_t)(packed & 0xffffff);
        break;
    }
    case DUCKDB_V2_LOGICAL_TYPE_ID_INTERVAL: {
        duckdb_v2_interval_t value = GET(duckdb_v2_interval_t);
        *a = value.months;
        *z = value.days;
        *signed_word = value.micros;
        break;
    }
    case DUCKDB_V2_LOGICAL_TYPE_ID_DECIMAL:
        *a = c->precision;
        *z = c->scale;
        if (c->precision <= 18) {
            int64_t value = c->precision <= 4 ? GET(int16_t) : c->precision <= 9 ? GET(int32_t) : GET(int64_t);
            *lower = (uint64_t)value;
            *signed_word = value < 0 ? -1 : 0;
            break;
        }
        // fall through
    case DUCKDB_V2_LOGICAL_TYPE_ID_HUGEINT:
        *lower = GET(duckdb_v2_hugeint_t).lower;
        *signed_word = GET(duckdb_v2_hugeint_t).upper;
        break;
    case DUCKDB_V2_LOGICAL_TYPE_ID_UHUGEINT:
        *lower = GET(duckdb_v2_uhugeint_t).lower;
        *upper = GET(duckdb_v2_uhugeint_t).upper;
        break;
    case DUCKDB_V2_LOGICAL_TYPE_ID_UUID:
        *lower = GET(duckdb_v2_hugeint_t).lower;
        *upper = (uint64_t)GET(duckdb_v2_hugeint_t).upper ^ (UINT64_C(1) << 63);
        break;
    default: break;
    }
#undef GET
    return (int32_t)c->type;
}

int32_t bloodduck_owned_cell(batch *b, idx_t col, idx_t row, duckdb_v2_value_handle *out,
                             duckdb_v2_error_info_handle *err) {
    if (col >= b->width || row >= b->length) return -2;
    return duckdb_v2_vector_get_value(b->columns[col].vector, row, out, err);
}
