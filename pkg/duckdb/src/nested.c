// The vector fast path stays allocation-free for primitive columns. Composite
// cells use v2's owned child values, preserving logical order on dictionaries.
#define DUCKDB_V2_API_ALLOW_UNSTABLE 1
#include "duckdb/duckdb_v2.h"
#include <stdlib.h>
#include <string.h>

#define TRY_VALUE(call) do { int32_t status = (call); if (status) return status; } while (0)

int32_t bloodduck_vector_cell(duckdb_v2_vector_handle v, idx_t idx, duckdb_v2_value_handle *value,
                              duckdb_v2_error_info_handle *err) {
    return duckdb_v2_vector_get_value(v, idx, value, err);
}

int32_t bloodduck_free_cell(duckdb_v2_value_handle *value) {
    return value ? (int32_t)duckdb_v2_value_destroy(value) : 0;
}

int32_t bloodduck_cell_logical(duckdb_v2_value_handle value, duckdb_v2_logical_type_handle *ty,
                               duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_get_logical_type(value, ty, err);
}

int32_t bloodduck_type_id(duckdb_v2_logical_type_handle ty, DUCKDB_V2_LOGICAL_TYPE_ID *id,
                          duckdb_v2_error_info_handle *err) {
    return duckdb_v2_logical_type_get_id(ty, id, err);
}

int32_t bloodduck_type_param_count(duckdb_v2_logical_type_handle ty, idx_t *count,
                                   duckdb_v2_error_info_handle *err) {
    return duckdb_v2_logical_type_get_param_count(ty, count, err);
}

int32_t bloodduck_free_type(duckdb_v2_logical_type_handle *ty) {
    return ty ? (int32_t)duckdb_v2_logical_type_destroy(ty) : 0;
}

int32_t bloodduck_cell_bigint(duckdb_v2_value_handle value, int64_t *out, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_get_bigint(value, out, err);
}

int32_t bloodduck_cell_is_null(duckdb_v2_value_handle cell, bool *answer, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_is_null(cell, answer, err);
}

int32_t bloodduck_cell_bool(duckdb_v2_value_handle cell, bool *answer, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_get_bool(cell, answer, err);
}

int32_t bloodduck_cell_unsigned(duckdb_v2_value_handle cell, uint64_t *answer, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_get_ubigint(cell, answer, err);
}

int32_t bloodduck_cell_double(duckdb_v2_value_handle cell, double *answer, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_get_double(cell, answer, err);
}

int32_t bloodduck_cell_child_count(duckdb_v2_value_handle cell, idx_t *count, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_get_child_count(cell, count, err);
}

int32_t bloodduck_cell_child(duckdb_v2_value_handle cell, idx_t index, duckdb_v2_value_handle *out,
                             duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_get_child(cell, index, out, err);
}

int32_t bloodduck_field(duckdb_v2_logical_type_handle type, idx_t index, uint8_t *dest, size_t cap,
                        idx_t *length, duckdb_v2_error_info_handle *err) {
    if (!length || (cap && !dest)) return -2;
    duckdb_v2_identifier_t name;
    duckdb_v2_value_handle param = NULL;
    TRY_VALUE(duckdb_v2_logical_type_get_param(type, index, &name, &param, err));
    *length = name.len;
    if (name.len && name.len <= cap) memcpy(dest, name.ptr, name.len);
    duckdb_v2_value_destroy(&param);
    return 0;
}

int32_t bloodduck_value_bytes(duckdb_v2_value_handle cell, bool blob, uint8_t *dest, size_t cap,
                              idx_t *length, duckdb_v2_error_info_handle *err) {
    if (!length || (cap && !dest)) return -2;
    duckdb_v2_str view;
    if (blob) TRY_VALUE(duckdb_v2_value_get_blob(cell, &view, err));
    else TRY_VALUE(duckdb_v2_value_get_varchar(cell, &view, err));
    *length = view.len;
    if (view.len && view.len <= cap) memcpy(dest, view.ptr, view.len);
    return 0;
}

int32_t bloodduck_value_extra(duckdb_v2_value_handle cell, int32_t kind, int64_t *signed_word, uint64_t *lower,
                              uint64_t *upper, int32_t *a, int32_t *z, duckdb_v2_error_info_handle *err) {
    switch (kind) {
    case DUCKDB_V2_LOGICAL_TYPE_ID_DATE: return duckdb_v2_value_get_date(cell, a, err);
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME: return duckdb_v2_value_get_time(cell, signed_word, err);
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME_NS: return duckdb_v2_value_get_time_ns(cell, signed_word, err);
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP: return duckdb_v2_value_get_timestamp(cell, signed_word, err);
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_SEC: return duckdb_v2_value_get_timestamp_sec(cell, signed_word, err);
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_MS: return duckdb_v2_value_get_timestamp_ms(cell, signed_word, err);
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_NS: return duckdb_v2_value_get_timestamp_ns(cell, signed_word, err);
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_TZ: return duckdb_v2_value_get_timestamp_tz(cell, signed_word, err);
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIMESTAMP_TZ_NS: return duckdb_v2_value_get_timestamp_tz_ns(cell, signed_word, err);
    case DUCKDB_V2_LOGICAL_TYPE_ID_TIME_TZ: {
        uint64_t packed;
        TRY_VALUE(duckdb_v2_value_get_time_tz(cell, &packed, err));
        *signed_word = (int64_t)(packed >> 24);
        *a = 57599 - (int32_t)(packed & 0xffffff);
        return 0;
    }
    case DUCKDB_V2_LOGICAL_TYPE_ID_INTERVAL: {
        duckdb_v2_interval_t value;
        TRY_VALUE(duckdb_v2_value_get_interval(cell, &value, err));
        *a = value.months;
        *z = value.days;
        *signed_word = value.micros;
        return 0;
    }
    case DUCKDB_V2_LOGICAL_TYPE_ID_DECIMAL:
    case DUCKDB_V2_LOGICAL_TYPE_ID_HUGEINT:
    case DUCKDB_V2_LOGICAL_TYPE_ID_UUID: {
        duckdb_v2_hugeint_t value;
        if (kind == DUCKDB_V2_LOGICAL_TYPE_ID_DECIMAL) {
            uint8_t width, scale;
            TRY_VALUE(duckdb_v2_value_get_decimal(cell, &value, &width, &scale, err));
            *a = width;
            *z = scale;
        } else if (kind == DUCKDB_V2_LOGICAL_TYPE_ID_UUID) {
            TRY_VALUE(duckdb_v2_value_get_uuid(cell, &value, err));
            *upper = (uint64_t)value.upper ^ (UINT64_C(1) << 63);
        } else {
            TRY_VALUE(duckdb_v2_value_get_hugeint(cell, &value, err));
        }
        *lower = value.lower;
        *signed_word = value.upper;
        return 0;
    }
    case DUCKDB_V2_LOGICAL_TYPE_ID_UHUGEINT: {
        duckdb_v2_uhugeint_t value;
        TRY_VALUE(duckdb_v2_value_get_uhugeint(cell, &value, err));
        *lower = value.lower;
        *upper = value.upper;
        return 0;
    }
    default: return -2;
    }
}

// Composite type inference supplies a borrowed hint for nullable inner groups.
// In flat groups the first non-null value supplies the type. Refuse different
// types rather than allowing DuckDB to round a BIGINT or a DECIMAL implicitly.
// *owned is always caller-owned, including on error, and never aliases hint.
static int32_t child_type(duckdb_v2_factory_handle factory, const duckdb_v2_value_handle *values,
                          size_t count, duckdb_v2_logical_type_handle hint, duckdb_v2_logical_type_handle *owned,
                          duckdb_v2_error_info_handle *err) {
    duckdb_v2_logical_type_handle expected = hint;
    *owned = NULL;
    for (size_t i = 0; i < count; ++i) {
        bool is_null;
        TRY_VALUE(duckdb_v2_value_is_null(values[i], &is_null, err));
        if (is_null) continue;
        duckdb_v2_logical_type_handle type = NULL;
        TRY_VALUE(duckdb_v2_value_get_logical_type(values[i], &type, err));
        if (!expected) {
            *owned = expected = type;
            continue;
        }
        bool equal = false;
        int32_t code = duckdb_v2_logical_type_is_equal(expected, type, &equal, err);
        duckdb_v2_logical_type_destroy(&type);
        if (code) return code;
        if (!equal) return -2;
    }
    if (expected) return 0;
    return duckdb_v2_factory_create_type_from_id(factory, DUCKDB_V2_LOGICAL_TYPE_ID_INTEGER,
                                                  NULL, NULL, 0, owned, err);
}

int32_t bloodduck_bind_list(duckdb_v2_factory_handle factory, bool fixed, duckdb_v2_logical_type_handle hint,
                            const duckdb_v2_value_handle *values, size_t count, duckdb_v2_value_handle *out,
                            duckdb_v2_error_info_handle *err) {
    duckdb_v2_logical_type_handle owned = NULL;
    int32_t code = child_type(factory, values, count, hint, &owned, err);
    if (!code) {
        duckdb_v2_logical_type_handle type = hint ? hint : owned;
        code = fixed ? duckdb_v2_value_create_array(factory, type, values, count, out, err)
                     : duckdb_v2_value_create_list(factory, type, values, count, out, err);
    }
    if (owned) duckdb_v2_logical_type_destroy(&owned);
    return code;
}

int32_t bloodduck_bind_map(duckdb_v2_factory_handle factory, duckdb_v2_logical_type_handle key_hint,
                           duckdb_v2_logical_type_handle value_hint, const duckdb_v2_value_handle *keys,
                           size_t count, const duckdb_v2_value_handle *values, size_t value_count,
                           duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    if (count != value_count) return -2;
    duckdb_v2_logical_type_handle key_type = NULL, value_type = NULL;
    int32_t code = child_type(factory, keys, count, key_hint, &key_type, err);
    if (!code) code = child_type(factory, values, count, value_hint, &value_type, err);
    if (!code) code = duckdb_v2_value_create_map(factory, key_hint ? key_hint : key_type,
                                                 value_hint ? value_hint : value_type, keys, values, count, out, err);
    if (value_type) duckdb_v2_logical_type_destroy(&value_type);
    if (key_type) duckdb_v2_logical_type_destroy(&key_type);
    return code;
}

extern int32_t bloodduck_bind_struct(duckdb_v2_factory_handle, const uint8_t *, size_t,
                                     const duckdb_v2_value_handle *, size_t,
                                     duckdb_v2_value_handle *, duckdb_v2_error_info_handle *);

// Construct a missing inner type from its concrete child types, never SQL.
// TUPLE has no type-id constructor, so take its type from an all-null value.
// The same technique reuses the existing checked field names for STRUCT.
int32_t bloodduck_composite_type(duckdb_v2_factory_handle factory, int32_t kind, uint64_t size,
                                 const uint8_t *names, size_t names_len,
                                 const duckdb_v2_logical_type_handle *types, size_t count,
                                 duckdb_v2_logical_type_handle *out, duckdb_v2_error_info_handle *err) {
    if (kind == 0)
        return duckdb_v2_factory_create_type_from_id(factory, DUCKDB_V2_LOGICAL_TYPE_ID_INTEGER,
                                                      NULL, NULL, 0, out, err);
    bool tuple = kind == DUCKDB_V2_LOGICAL_TYPE_ID_TUPLE;
    bool record = kind == DUCKDB_V2_LOGICAL_TYPE_ID_STRUCT;
    bool fixed = kind == DUCKDB_V2_LOGICAL_TYPE_ID_ARRAY;
    if (!tuple && !record && !fixed && kind != DUCKDB_V2_LOGICAL_TYPE_ID_MAP && kind != DUCKDB_V2_LOGICAL_TYPE_ID_LIST)
        return -2;
    if (fixed && (count != 1 || !size || size > INT64_MAX)) return -2;
    size_t n = count + fixed;
    duckdb_v2_value_handle *args = n ? calloc(n, sizeof(*args)) : NULL;
    if (n && !args) return -1;
    int32_t code = 0;
    for (size_t i = 0; i < count && !code; ++i)
        code = (tuple || record) ? duckdb_v2_value_create_null(factory, types[i], &args[i], err)
                                : duckdb_v2_value_create_type(factory, types[i], &args[i], err);
    if (!code && fixed) code = duckdb_v2_value_create_bigint(factory, (int64_t)size, &args[count], err);
    if (!code && (tuple || record)) {
        duckdb_v2_value_handle value = NULL;
        code = tuple ? duckdb_v2_value_create_tuple(factory, args, count, &value, err)
                     : bloodduck_bind_struct(factory, names, names_len, args, count, &value, err);
        if (!code) code = duckdb_v2_value_get_logical_type(value, out, err);
        if (value) duckdb_v2_value_destroy(&value);
    } else if (!code) {
        code = duckdb_v2_factory_create_type_from_id(factory, (DUCKDB_V2_LOGICAL_TYPE_ID)kind,
                                                      NULL, args, n, out, err);
    }
    for (size_t i = 0; i < n; ++i) if (args[i]) duckdb_v2_value_destroy(&args[i]);
    free(args);
    return code;
}
