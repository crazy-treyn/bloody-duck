// Exercise collection binding, checked writes and sliced buffers against DuckDB.
#include "../pkg/duckdb/src/bridge.c"
#include "../pkg/duckdb/src/bulk.c"
#include <assert.h>

#define OK(call) do { int code_ = (call); if (code_) { \
    fprintf(stderr, "%s:%d: %s failed (%d)\n", __FILE__, __LINE__, #call, code_); abort(); } } while (0)
#define REJECT(call) assert((call) == -2)

static duckdb_v2_connection_handle conn;
static duckdb_v2_factory_handle factory;

static duckdb_v2_sql_statement_handle parse(const char *sql) {
    duckdb_v2_statement_iterator_handle it;
    duckdb_v2_sql_statement_handle stmt;
    OK(duckdb_v2_parse_sql(conn, sql, true, &it, NULL));
    OK(duckdb_v2_statement_iterator_next(it, &stmt, NULL));
    OK(duckdb_v2_statement_iterator_destroy(&it));
    assert(stmt);
    return stmt;
}

static duckdb_v2_result_handle execute(const char *sql, bulk_writer *b) {
    duckdb_v2_sql_statement_handle stmt = parse(sql);
    if (b) {
        OK(bloodduck_bulk_bind(b, stmt, NULL));
        REJECT(bloodduck_bulk_bind(b, stmt, NULL));
        int64_t extra = 0;
        REJECT(bloodduck_bulk_i64(b, 0, &extra, 1, NULL));
    }
    duckdb_v2_result_handle result;
    OK(duckdb_v2_statement_execute(conn, stmt, NULL, NULL, 0, &result, NULL));
    OK(duckdb_v2_sql_statement_destroy(&stmt));
    return result;
}

static idx_t run(const char *sql, bulk_writer *b) {
    duckdb_v2_result_handle result = execute(sql, b);
    idx_t changed;
    OK(duckdb_v2_result_drain(result, &changed, NULL));
    OK(duckdb_v2_result_destroy(&result));
    return changed;
}

static void expect_true(const char *sql, bulk_writer *b) {
    duckdb_v2_result_handle result = execute(sql, b);
    duckdb_v2_data_chunk_handle chunk;
    duckdb_v2_vector_handle vector;
    duckdb_v2_value_handle cell;
    bool answer = false;
    OK(duckdb_v2_result_fetch_chunk(result, &chunk, NULL));
    assert(chunk);
    OK(duckdb_v2_data_chunk_get_vector(chunk, 0, &vector, NULL));
    OK(duckdb_v2_vector_get_value(vector, 0, &cell, NULL));
    OK(duckdb_v2_value_get_bool(cell, &answer, NULL));
    if (!answer) {
        fprintf(stderr, "Unexpected result: %s\n", sql);
        abort();
    }
    OK(duckdb_v2_value_destroy(&cell));
    OK(duckdb_v2_data_chunk_destroy(&chunk));
    OK(duckdb_v2_result_fetch_chunk(result, &chunk, NULL));
    assert(!chunk);
    OK(duckdb_v2_result_destroy(&result));
}

static void check_invalid(void) {
    bulk_writer *b = NULL;
    uint64_t cap = 1;
    const int32_t types[] = {14, 23, 10};
    const int32_t unsupported[] = {14, 36};
    bloodduck_bulk_close(NULL);
    REJECT(bloodduck_bulk_create(factory, types, 3, NULL, &cap, NULL));
    REJECT(bloodduck_bulk_create(factory, types, 3, &b, NULL, NULL));
    REJECT(bloodduck_bulk_create(NULL, types, 3, &b, &cap, NULL));
    REJECT(bloodduck_bulk_create(factory, NULL, 3, &b, &cap, NULL));
    REJECT(bloodduck_bulk_create(factory, types, 0, &b, &cap, NULL));
    REJECT(bloodduck_bulk_create(factory, types, SIZE_MAX, &b, &cap, NULL));
    REJECT(bloodduck_bulk_create(factory, unsupported, 2, &b, &cap, NULL));
    assert(!b && cap == 0);
    OK(bloodduck_bulk_create(factory, types, 3, &b, &cap, NULL));
    const int64_t ids[] = {1, 2};
    const double numbers[] = {1.25, 2.75};
    const uint8_t *raw = (const uint8_t *)ids;
    const uint8_t bits[] = {128};
    REJECT(bloodduck_bulk_i64(b, 0, ids, 0, NULL));
    REJECT(bloodduck_bulk_i64(b, 0, ids, cap + 1, NULL));
    REJECT(bloodduck_bulk_i64(b, 0, ids, SIZE_MAX, NULL));
    REJECT(bloodduck_bulk_i64(b, 1, ids, 2, NULL));
    REJECT(bloodduck_bulk_i64(b, UINT64_MAX, ids, 2, NULL));
    REJECT(bloodduck_bulk_f64(b, 0, numbers, 2, NULL));
    REJECT(bloodduck_bulk_i64(b, 0, NULL, 2, NULL));
    REJECT(bloodduck_bulk_write(b, 0, 14, 2, raw, SIZE_MAX, 0, NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_write(b, 0, 14, 2, raw, 16, 0, bits, SIZE_MAX, 0, NULL));
    REJECT(bloodduck_bulk_write(b, 0, 14, 2, raw, 15, 0, NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_write(b, 0, 14, 2, raw, 16, 1, NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_write(b, 0, 14, 2, raw, 16, UINT64_MAX, NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_write(b, 0, 14, 2, raw, 16, 0, NULL, 1, 0, NULL));
    REJECT(bloodduck_bulk_write(b, 0, 14, 2, raw, 16, 0, bits, 1, 7, NULL));
    REJECT(bloodduck_bulk_write(b, 0, 14, 2, raw, 16, 0, bits, 1, UINT64_MAX, NULL));
    OK(bloodduck_bulk_i64(b, 0, ids, 2, NULL));
    duckdb_v2_sql_statement_handle stmt = parse("SELECT * FROM __blood_input");
    REJECT(bloodduck_bulk_bind(b, stmt, NULL));
    OK(duckdb_v2_sql_statement_destroy(&stmt));
    REJECT(bloodduck_bulk_i64(b, 0, ids, 2, NULL));
    REJECT(bloodduck_bulk_f64(b, 1, numbers, SIZE_MAX, NULL));
    REJECT(bloodduck_bulk_f64(b, 1, numbers, 1, NULL));
    OK(bloodduck_bulk_f64(b, 1, numbers, 2, NULL));
    REJECT(bloodduck_bulk_write(b, 2, 10, 2, bits, 1, 7, NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_write(b, 2, 10, 2, bits, 1, UINT64_MAX, NULL, 0, 0, NULL));
    OK(bloodduck_bulk_write(b, 2, 10, 2, bits, 1, 6, NULL, 0, 0, NULL));
    expect_true("SELECT count(*)=2 AND sum(col1)=3 AND sum(col2)=4 AND bool_and(col3=(col1=2)) "
                "FROM __blood_input", b);
    bloodduck_bulk_close(b);

    OK(bloodduck_bulk_create(factory, types, 3, &b, &cap, NULL));
    OK(bloodduck_bulk_i64(b, 0, ids, 2, NULL));
    bloodduck_bulk_close(b); // abandoned partial chunk

    OK(bloodduck_bulk_create(factory, types, 1, &b, &cap, NULL));
    stmt = parse("CREATE TABLE unexpected(i BIGINT)");
    duckdb_v2_error_info_handle err = NULL;
    assert(bloodduck_bulk_bind(b, stmt, &err) == DUCKDB_V2_ERROR_INPUT_INVALID);
    assert(err);
    OK(duckdb_v2_error_info_destroy(&err));
    OK(duckdb_v2_sql_statement_destroy(&stmt));
    expect_true("SELECT count(*)=0 FROM __blood_input", b);
    bloodduck_bulk_close(b);
}

static void check_types(void) {
    int32_t types[] = {11, 12, 13, 14, 28, 29, 30, 31, 22, 23};
    bulk_writer *b;
    uint64_t cap;
    OK(bloodduck_bulk_create(factory, types, 10, &b, &cap, NULL));
    const int8_t i8 = INT8_MIN;
    const int16_t i16 = INT16_MIN;
    const int32_t i32 = INT32_MIN;
    const int64_t i64 = INT64_MIN;
    const uint8_t u8 = UINT8_MAX;
    const uint16_t u16 = UINT16_MAX;
    const uint32_t u32 = UINT32_MAX;
    const uint64_t u64 = UINT64_MAX;
    const float f = 1.5f;
    const double d = -3.25;
    const void *input[] = {&i8, &i16, &i32, &i64, &u8, &u16, &u32, &u64, &f, &d};
    size_t sizes[] = {1, 2, 4, 8, 1, 2, 4, 8, 4, 8};
    for (size_t col = 0; col < 10; ++col) {
        // Intentionally unaligned; only the second element belongs to the slice.
        uint8_t data[17] = {0};
        size_t n = sizes[col];
        memcpy(data + 1 + n, input[col], n);
        OK(bloodduck_bulk_write(b, col, types[col], 1, data + 1, n * 2, 1, NULL, 0, 0, NULL));
        memset(data, 0, sizeof(data));
    }
    expect_true("SELECT col1=-128 AND col2=-32768 AND col3=-2147483648 AND col4=-9223372036854775808 "
                "AND col5=255 AND col6=65535 AND col7=4294967295 AND col8=18446744073709551615 "
                "AND col9=1.5 AND col10=-3.25 FROM __blood_input", b);
    bloodduck_bulk_close(b);
}

static void set_bit(uint8_t *bits, size_t index) {
    bits[index >> 3] |= (uint8_t)(1u << (index & 7));
}

static void check_chunks(void) {
    const int32_t types[] = {14, 10};
    bulk_writer *b;
    uint64_t cap;
    OK(bloodduck_bulk_create(factory, types, 2, &b, &cap, NULL));
    assert(cap >= 72);
    size_t total = 0;
    // Exhaust every bit offset and tail width with exact-sized allocations,
    // then use a full chunk without a bitmap to catch old NULL bits.
    for (size_t k = 0; k <= 64; ++k) {
        size_t n = k == 64 ? cap : 61 + (k % 8);
        size_t valid_start = 8 + k / 8, value_start = 15 - k % 8;
        size_t valid_len = k == 64 ? 0 : (valid_start + n + 7) / 8;
        size_t value_len = (value_start + n + 7) / 8;
        uint8_t *valid = valid_len ? calloc(valid_len, 1) : NULL;
        uint8_t *values = calloc(value_len, 1);
        int64_t *ids = calloc(n, sizeof(*ids));
        assert((valid || !valid_len) && values && ids);
        for (size_t i = 0; i < n; ++i) {
            ids[i] = (int64_t)(total + i);
            if (valid && ids[i] % 5) set_bit(valid, valid_start + i);
            if (ids[i] % 3 == 0) set_bit(values, value_start + i);
        }
        OK(bloodduck_bulk_i64(b, 0, ids, n, NULL));
        free(ids);
        OK(bloodduck_bulk_write(b, 1, 10, n, values, value_len, value_start, valid, valid_len, valid_start, NULL));
        free(valid);
        free(values);
        total += n;
    }
    run("CREATE TABLE items(i BIGINT PRIMARY KEY, flag BOOLEAN)", NULL);
    assert(run("INSERT INTO items SELECT * FROM __blood_input", b) == total);
    bloodduck_bulk_close(b);
    char query[400];
    int len = snprintf(query, sizeof(query),
        "SELECT count(*)=%zu AND min(i)=0 AND max(i)=%zu AND bool_and(flag IS NOT DISTINCT FROM "
        "CASE WHEN i<%zu AND i%%5=0 THEN NULL ELSE i%%3=0 END) FROM items", total, total - 1, total - cap);
    assert(len > 0 && (size_t)len < sizeof(query));
    expect_true(query, NULL);
}

#define DECIMAL_ID(p, s) (21 | ((p) << 8) | ((s) << 16))
static void check_decimals(void) {
    const int32_t invalid[] = {
        21, DECIMAL_ID(0, 1), DECIMAL_ID(39, 0), DECIMAL_ID(4, 5), DECIMAL_ID(9, 2) | (1 << 24), -235
    };
    bulk_writer *b;
    uint64_t cap;
    for (size_t i = 0; i < sizeof(invalid) / sizeof(*invalid); ++i) {
        REJECT(bloodduck_bulk_create(factory, &invalid[i], 1, &b, &cap, NULL));
        assert(!b && !cap);
    }
    const uint8_t validity[] = {0xc0, 0x06}; // bit offset 6, only row 2 is NULL
    __int128 bound = 1;
    for (int p = 1; p <= 38; ++p) {
        bound *= 10;
        // Exercise every physical width, including the exact scale boundaries.
        int scale = p % 3 == 0 ? 0 : p % 3 == 1 ? p : p / 2;
        int32_t id = DECIMAL_ID(p, scale);
        OK(bloodduck_bulk_create(factory, &id, 1, &b, &cap, NULL));
        const __int128 input[] = {bound, -bound, bound - 1, 1, bound, 0, 1 - bound};
        uint8_t bytes[sizeof(input) + 1];
        memcpy(bytes + 1, input, sizeof(input));
        for (size_t j = 0; j < 2; ++j)
            REJECT(bloodduck_bulk_write(b, 0, id, 1, bytes + 1, sizeof(input), j, NULL, 0, 0, NULL));
        REJECT(bloodduck_bulk_write(b, 0, id, 5, bytes + 1, sizeof(input) - 1, 2, validity, 2, 6, NULL));
        OK(bloodduck_bulk_write(b, 0, id, 5, bytes + 1, sizeof(input), 2, validity, 2, 6, NULL));

        char digits[42], sql[400];
        int pos = 0;
        if (p == scale) digits[pos++] = '0';
        for (int i = 0; i < p; ++i) {
            if (i == p - scale) digits[pos++] = '.';
            digits[pos++] = '9';
        }
        digits[pos] = 0;
        int len = snprintf(sql, sizeof(sql),
            "SELECT count(*)=5 AND count(col1)=4 AND typeof(max(col1))='DECIMAL(%d,%d)' "
            "AND max(col1)='%s'::DECIMAL(%d,%d) AND min(col1)='-%s'::DECIMAL(%d,%d) FROM __blood_input",
            p, scale, digits, p, scale, digits, p, scale);
        assert(len > 0 && (size_t)len < sizeof(sql));
        expect_true(sql, b);
        bloodduck_bulk_close(b);
    }
}

static void check_temporal(void) {
    const int32_t types[] = {15, 16, 35, 17, 18, 19, 20, 32, 33};
    enum { WIDTH = sizeof(types) / sizeof(*types), ROWS = 5 };
    const int64_t limits[] = {
        INT32_MAX, INT64_C(86400000000), INT64_C(86400000000000), INT64_MAX / 1000000, INT64_MAX / 1000
    };
    const uint8_t validity[] = {0xc0, 0x06};
    uint8_t raw[WIDTH][1 + ROWS * 8] = {{0}};
    bulk_writer *b;
    uint64_t cap;
    OK(bloodduck_bulk_create(factory, types, WIDTH, &b, &cap, NULL));
    for (int col = 0; col < WIDTH; ++col) {
        int32_t id = types[col];
        if (col == 0) {
            int32_t days[] = {INT32_MAX, -INT32_MAX, INT32_MIN, -1, 1};
            memcpy(raw[col] + 1, days, sizeof(days));
        } else {
            int64_t ticks[] = {INT64_MAX, -INT64_MAX, INT64_MIN, -1, INT64_MIN};
            if (col <= 2) {
                ticks[0] = 0;
                ticks[1] = limits[col];
                ticks[3] = 1;
                ticks[4] = limits[col] - 1;
            } else if (col <= 4) {
                ticks[3] = -limits[col];
                ticks[4] = limits[col];
            }
            memcpy(raw[col] + 1, ticks, sizeof(ticks));
        }
        size_t n = col == 0 ? 4 * ROWS : 8 * ROWS;
        if (col <= 4)
            REJECT(bloodduck_bulk_write(b, col, id, ROWS, raw[col] + 1, n, 0, NULL, 0, 0, NULL));
        if (col >= 1 && col <= 4) {
            int64_t bad[ROWS] = {limits[col] + 1};
            REJECT(bloodduck_bulk_write(b, col, id, ROWS, (uint8_t *)bad, n, 0, validity, 2, 6, NULL));
            bad[0] = col <= 2 ? -1 : -limits[col] - 1;
            REJECT(bloodduck_bulk_write(b, col, id, ROWS, (uint8_t *)bad, n, 0, validity, 2, 6, NULL));
        }
        OK(bloodduck_bulk_write(b, col, id, ROWS, raw[col] + 1, n, 0, validity, 2, 6, NULL));
    }
    duckdb_v2_result_handle result = execute("SELECT * FROM __blood_input", b);
    duckdb_v2_schema_handle schema;
    duckdb_v2_data_chunk_handle chunk;
    OK(duckdb_v2_result_get_schema(result, &schema, NULL));
    OK(duckdb_v2_result_fetch_chunk(result, &chunk, NULL));
    for (int col = 0; col < WIDTH; ++col) {
        duckdb_v2_vector_handle vec;
        duckdb_v2_vector_view view;
        duckdb_v2_identifier_t name;
        duckdb_v2_logical_type_handle type;
        DUCKDB_V2_LOGICAL_TYPE_ID id;
        OK(duckdb_v2_schema_get_field(schema, col, &name, &type, NULL));
        OK(duckdb_v2_logical_type_get_id(type, &id, NULL));
        assert((int32_t)id == types[col]);
        OK(duckdb_v2_data_chunk_get_vector(chunk, col, &vec, NULL));
        OK(duckdb_v2_vector_get_view(vec, &view, NULL));
        assert(view.count == ROWS && view.validity);
        size_t stride = col == 0 ? 4 : 8;
        for (idx_t row = 0; row < ROWS; ++row) {
            idx_t i = view.sel ? view.sel[row] : row;
            assert(((view.validity[i / 64] >> (i % 64)) & 1) == (row != 2));
            if (row != 2)
                assert(!memcmp((const uint8_t *)view.data + i * stride, raw[col] + 1 + row * stride, stride));
        }
    }
    OK(duckdb_v2_data_chunk_destroy(&chunk));
    OK(duckdb_v2_schema_destroy(&schema));
    OK(duckdb_v2_result_destroy(&result));
    bloodduck_bulk_close(b);
}

static void check_binary(void) {
    const int32_t types[] = {25, 26};
    static const uint8_t data[] = "skip" "a\0b" "123456789012" "abcdefghijklm" "\xff" "\xcf\x80" "abcdefghijklmn" "tail";
    const uint8_t validity[] = {0x80, 0x1b}; // starts at bit 7, skip invalid UTF-8 on row 3
    const int32_t offsets32[] = {-1, 4, 7, 19, 32, 33, 49, 49, -1};
    const int64_t offsets64[] = {-1, 4, 7, 19, 32, 33, 49, 49, -1};
    const int32_t invalid[][3] = {{-1, 0, 0}, {1, -1, 2}, {2, 1, 2}, {1, 2, 5}, {0, 3, 3}, {0, 1, 2}};
    const int64_t wide[][2] = {{INT64_MIN, 0}, {0, INT64_MAX}, {0, INT64_C(4294967296)}};
    const uint8_t malformed[] = {'x', 0, 0xff, 0};
    const uint8_t split[] = {0xcf, 0x80}; // valid together, invalid as two separate strings
    const uint8_t *off = (const uint8_t *)offsets32;
    size_t size = sizeof(offsets32);
    bulk_writer *b;
    uint64_t cap;
    OK(bloodduck_bulk_create(factory, types, 2, &b, &cap, NULL));
    REJECT(bloodduck_bulk_write(b, 0, 25, 1, data, sizeof(data), 0, NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_binary(b, 0, 25, 1, NULL, size, false, 1, data, sizeof(data), NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_binary(b, 0, 25, 1, off, size, false, 1, NULL, sizeof(data), NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_binary(b, 0, 25, 1, off, SIZE_MAX, false, 1, data, sizeof(data), NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_binary(b, 0, 25, 1, off, size, false, 1, data, SIZE_MAX, NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_binary(b, 0, 25, 1, off, size, false, UINT64_MAX, data, sizeof(data), NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_binary(b, 0, 25, 6, off, 31, false, 1, data, sizeof(data), NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_binary(b, 0, 25, 6, off, size, false, 1, data, sizeof(data), validity, 1, 7, NULL));
    REJECT(bloodduck_bulk_binary(b, 0, 25, 6, off, size, false, 1, data, sizeof(data), NULL, 0, 0, NULL));
    for (size_t i = 0; i < 5; ++i)
        REJECT(bloodduck_bulk_binary(b, 0, 25, 2, (const uint8_t *)invalid[i], sizeof(invalid[i]),
                                      false, 0, malformed, sizeof(malformed), NULL, 0, 0, NULL));
    REJECT(bloodduck_bulk_binary(b, 0, 25, 2, (const uint8_t *)invalid[5], sizeof(invalid[5]),
                                  false, 0, split, sizeof(split), NULL, 0, 0, NULL));
    for (size_t i = 0; i < 3; ++i)
        REJECT(bloodduck_bulk_binary(b, 0, 25, 1, (const uint8_t *)wide[i], sizeof(wide[i]),
                                      true, 0, data, INT64_C(4294967296), NULL, 0, 0, NULL));

    for (int i = 0; i < 8; ++i) {
        // Supply unaligned buffers and overwrite them immediately after each write.
        for (int col = 0; col < 2; ++col) {
            bool large = (i + col) % 2;
            uint8_t raw[sizeof(offsets64) + 1], bytes[sizeof(data)];
            size_t n = large ? sizeof(offsets64) : sizeof(offsets32);
            if (large) memcpy(raw + 1, offsets64, n);
            else memcpy(raw + 1, offsets32, n);
            memcpy(bytes, data, sizeof(bytes));
            if (col == 1)
                REJECT(bloodduck_bulk_binary(b, 1, 26, 5, raw + 1, n, large, 1, bytes, sizeof(bytes), NULL, 0, 0, NULL));
            OK(bloodduck_bulk_binary(b, col, types[col], 6, raw + 1, n, large, 1, bytes, sizeof(bytes),
                                     validity, col ? 0 : sizeof(validity), 7, NULL));
            memset(raw, 0, sizeof(raw));
            memset(bytes, 0, sizeof(bytes));
        }
    }
    const uint8_t empty[8] = {0};
    for (int col = 0; col < 2; ++col)
        OK(bloodduck_bulk_binary(b, col, types[col], 1, empty, sizeof(empty), false, 0, NULL, 0, NULL, 0, 0, NULL));
    expect_true("SELECT count(*)=49 AND count(col1)=41 AND count(col2)=49 AND sum(octet_length(col2))=360 "
                "AND count(*) FILTER (WHERE col1='')=9 AND count(*) FILTER (WHERE hex(col1)='610062')=8 "
                "AND count(*) FILTER (WHERE col1='123456789012')=8 AND count(*) FILTER (WHERE col1='abcdefghijklm')=8 "
                "AND count(*) FILTER (WHERE col1='πabcdefghijklmn')=8 AND bool_and(CASE WHEN col1 IS NULL "
                "THEN hex(col2)='FF' ELSE hex(col1)=hex(col2) END) FROM __blood_input", b);
    bloodduck_bulk_close(b);
}

static void check_nested(void) {
    const int32_t ids[] = {100, 101, 108, 14, 25, 14};
    const uint64_t args[] = {2, 0, 2, 0, 0, 0};
    const uint8_t names[] = "items\0tag";
    bulk_writer *b;
    uint64_t cap;
    OK(bloodduck_bulk_nested(factory, 2, ids, 6, args, 6, names, sizeof(names), &b, &cap, NULL));
    const uint64_t lengths[] = {2, 0, 0};
    const uint8_t mask[] = {5};
    const int64_t data[] = {1, 2, 3, 4};
    const uint32_t offsets[] = {0, 5, 5, 9};
    const uint8_t text[] = "alphabeta";
    OK(bloodduck_bulk_group(b, 0, 3, NULL, 0, mask, 1, NULL));
    OK(bloodduck_bulk_group(b, 1, 3, lengths, 3, mask, 1, NULL));
    OK(bloodduck_bulk_group(b, 2, 2, NULL, 0, NULL, 0, NULL));
    OK(bloodduck_bulk_i64(b, 3, data, 4, NULL));
    OK(bloodduck_bulk_binary(b, 4, 25, 3, (const uint8_t *)offsets, sizeof(offsets), false, 0, text,
                             sizeof(text) - 1, mask, 1, 0, NULL));
    OK(bloodduck_bulk_i64(b, 5, data, 3, NULL));
    expect_true("SELECT count(*)=3 AND count(col1)=2 AND count(col1.tag)=2 AND sum(col2)=6 "
                "AND count_if(col1.items=[[1,2],[3,4]] AND col1.tag='alpha')=1 "
                "AND count_if(col1.items=[] AND col1.tag='beta')=1 FROM __blood_input", b);
    bloodduck_bulk_close(b);
}

static void check_nested_invalid(void) {
    bulk_writer *b;
    uint64_t capacity;
    const int32_t ids[] = {100, 101, 14};
    uint64_t args[] = {1, 0, 0};
    const uint8_t names[] = "numbers";
    REJECT(bloodduck_bulk_nested(factory, 0, ids, 3, args, 3, names, sizeof(names), &b, &capacity, NULL));
    REJECT(bloodduck_bulk_nested(factory, 1, ids, 3, args, 2, names, sizeof(names), &b, &capacity, NULL));
    REJECT(bloodduck_bulk_nested(factory, 1, ids, 3, args, 3, NULL, 0, &b, &capacity, NULL));
    REJECT(bloodduck_bulk_nested(factory, 1, ids, 3, args, 3, names, sizeof(names)-1, &b, &capacity, NULL));
    REJECT(bloodduck_bulk_nested(factory, 2, ids, 3, args, 3, names, sizeof(names), &b, &capacity, NULL));
    REJECT(bloodduck_bulk_nested(factory, 1, ids + 2, 1, args + 2, 1, names, sizeof(names), &b, &capacity, NULL));
    REJECT(bloodduck_bulk_nested(factory, 1, ids + 1, 1, args + 1, 1, NULL, 0, &b, &capacity, NULL));
    REJECT(bloodduck_bulk_nested(factory, 1, ids + 1, 2, args, 2, NULL, 0, &b, &capacity, NULL));
    args[0] = UINT64_MAX;
    REJECT(bloodduck_bulk_nested(factory, 1, ids, 3, args, 3, names, sizeof(names), &b, &capacity, NULL));
    int32_t fixed_ids[] = {108, 108, 14};
    REJECT(bloodduck_bulk_nested(factory, 1, fixed_ids, 3, args, 3, NULL, 0, &b, &capacity, NULL));
    args[0] = 256;
    args[1] = 256;
    REJECT(bloodduck_bulk_nested(factory, 1, fixed_ids, 3, args, 3, NULL, 0, &b, &capacity, NULL));
    const int32_t wide[] = {108, 100, 14, 14, 14};
    const uint64_t sizes[] = {16384, 3, 0, 0, 0};
    const uint8_t fields[] = "a\0b\0c";
    REJECT(bloodduck_bulk_nested(factory, 1, wide, 5, sizes, 5, fields, sizeof(fields), &b, &capacity, NULL));
    int32_t deep[66];
    uint64_t params[66] = {0};
    for (int i = 0; i < 65; ++i) deep[i] = 101;
    deep[65] = 14;
    REJECT(bloodduck_bulk_nested(factory, 1, deep, 66, params, 66, NULL, 0, &b, &capacity, NULL));
    assert(!b && !capacity);

    args[0] = 1;
    args[1] = 0;
    OK(bloodduck_bulk_nested(factory, 1, ids, 3, args, 3, names, sizeof(names), &b, &capacity, NULL));
    uint64_t lengths[2] = {1, 1};
    uint8_t mask = 1;
    REJECT(bloodduck_bulk_group(NULL, 0, 2, NULL, 0, NULL, 0, NULL));
    REJECT(bloodduck_bulk_group(b, 3, 2, NULL, 0, NULL, 0, NULL));
    REJECT(bloodduck_bulk_group(b, 1, 2, lengths, 2, NULL, 0, NULL));
    REJECT(bloodduck_bulk_group(b, 0, 2, lengths, 2, NULL, 0, NULL));
    REJECT(bloodduck_bulk_group(b, 0, 0, NULL, 0, NULL, 0, NULL));
    OK(bloodduck_bulk_group(b, 0, 2, NULL, 0, NULL, 0, NULL));
    REJECT(bloodduck_bulk_group(b, 1, 1, lengths, 1, NULL, 0, NULL));
    REJECT(bloodduck_bulk_group(b, 1, 2, lengths, 1, NULL, 0, NULL));
    REJECT(bloodduck_bulk_group(b, 1, 2, lengths, 2, &mask, 1, NULL));
    REJECT(bloodduck_bulk_group(b, 1, 2, NULL, 2, NULL, 0, NULL));
    lengths[1] = UINT64_MAX;
    REJECT(bloodduck_bulk_group(b, 1, 2, lengths, 2, NULL, 0, NULL));
    lengths[1] = 0;
    OK(bloodduck_bulk_group(b, 1, 2, lengths, 2, &mask, 1, NULL));
    REJECT(bloodduck_bulk_group(b, 2, 1, NULL, 0, NULL, 0, NULL));
    const int64_t data[2] = {3, 5};
    REJECT(bloodduck_bulk_i64(b, 2, data, 2, NULL));
    OK(bloodduck_bulk_i64(b, 2, data, 1, NULL));
    expect_true("SELECT count(*)=2 AND count(col1.numbers)=1 AND count_if(col1.numbers=[3])=1 "
                "FROM __blood_input", b);
    bloodduck_bulk_close(b);
}

static void check_nested_validity(void) {
    const int32_t ids[] = {101, 108, 14};
    const uint64_t args[] = {0, 2, 0};
    bulk_writer *b;
    uint64_t cap;
    OK(bloodduck_bulk_nested(factory, 1, ids, 3, args, 3, NULL, 0, &b, &cap, NULL));
    const int64_t values[] = {1, 2, 3, 4};
    const uint8_t arrays = 1, elements = 0x0d;
    const uint64_t len = 2;
    for (size_t i = 0; i < 3; ++i) {
        // A partially invalid vector, then empty children, then all valid
        // without validity buffers. No bits may survive from a prior chunk.
        uint64_t n = i == 1 ? 0 : len;
        OK(bloodduck_bulk_group(b, 0, 1, &n, 1, NULL, 0, NULL));
        OK(bloodduck_bulk_group(b, 1, n, NULL, 0, i ? NULL : &arrays, i ? 0 : 1, NULL));
        OK(bloodduck_bulk_write(b, 2, 14, n * 2, (const uint8_t *)values, sizeof(values), 0,
                                i ? NULL : &elements, i ? 0 : 1, 0, NULL));
    }
    expect_true("SELECT count(*)=3 AND count_if(col1=[[1,NULL], NULL])=1 AND count_if(col1=[])=1 "
                "AND count_if(col1=[[1,2],[3,4]])=1 FROM __blood_input", b);
    bloodduck_bulk_close(b);
}

static void check_hidden_descendants(void) {
    const int32_t ids[] = {100, 14, 101, 14, 108, 15, 25, 14};
    const uint64_t args[] = {4, 0, 0, 0, 2, 0, 0, 0};
    const uint8_t names[] = "a\0b\0c\0tag";
    bulk_writer *b;
    uint64_t cap;
    OK(bloodduck_bulk_nested(factory, 2, ids, 8, args, 8, names, sizeof(names), &b, &cap, NULL));
    const int64_t data[] = {1, 2, 3};
    const uint8_t parent = 5;
    OK(bloodduck_bulk_group(b, 0, 3, NULL, 0, &parent, 1, NULL));
    OK(bloodduck_bulk_i64(b, 1, data, 3, NULL));

    // LIST lengths must describe only visible children, even when the
    // list's own input mask has no nulls.
    uint64_t lengths[] = {2, 1, 0};
    REJECT(bloodduck_bulk_group(b, 2, 3, lengths, 3, NULL, 0, NULL));
    lengths[1] = 0;
    OK(bloodduck_bulk_group(b, 2, 3, lengths, 3, NULL, 0, NULL));
    OK(bloodduck_bulk_i64(b, 3, data, 2, NULL));

    // Hidden grandchildren contain unrepresentable DATEs. Intersect the
    // parent mask with a sliced mask that invalidates the final element.
    const int32_t days[] = {1, 2, INT32_MIN, INT32_MIN, 3, INT32_MIN};
    const uint8_t valid[] = {0xc0, 7};
    OK(bloodduck_bulk_group(b, 4, 3, NULL, 0, NULL, 0, NULL));
    OK(bloodduck_bulk_write(b, 5, 15, 6, (const uint8_t *)days, sizeof(days), 0, valid, 2, 6, NULL));
    const uint32_t offsets[] = {0, 1, 2, 3};
    const uint8_t labels[] = {'x', 0xff, 'z'};
    OK(bloodduck_bulk_binary(b, 6, 25, 3, (const uint8_t *)offsets, sizeof(offsets), false, 0,
                             labels, sizeof(labels), NULL, 0, 0, NULL));
    OK(bloodduck_bulk_i64(b, 7, data, 3, NULL));
    run("CREATE TABLE hidden (s STRUCT(a BIGINT, b BIGINT[], c DATE[2], tag VARCHAR), id BIGINT)", NULL);
    run("INSERT INTO hidden SELECT * FROM __blood_input", b);
    bloodduck_bulk_close(b);
    expect_true("SELECT s IS NULL AND s.a IS NULL AND s.b IS NULL AND s.c IS NULL AND s.tag IS NULL "
                "FROM hidden WHERE id=2", NULL);
    expect_true("SELECT s.a=1 AND s.b=[1,2] AND s.c=[DATE '1970-01-02',DATE '1970-01-03'] AND s.tag='x' "
                "FROM hidden WHERE id=1", NULL);
    expect_true("SELECT s.a=3 AND s.b=[] AND s.c=[DATE '1970-01-04',NULL] AND s.tag='z' "
                "FROM hidden WHERE id=3", NULL);
}

static void check_nested_sizes(void) {
    const int32_t ids[] = {101, 100, 14, 25};
    const uint64_t args[] = {0, 2, 0, 0};
    const uint8_t names[] = "n\0label";
    bulk_writer *b;
    uint64_t cap;
    OK(bloodduck_bulk_nested(factory, 1, ids, 4, args, 4, names, sizeof(names), &b, &cap, NULL));
    uint64_t too_many = BULK_CHILD_LIMIT / 3 + 1;
    REJECT(bloodduck_bulk_group(b, 0, 1, &too_many, 1, NULL, 0, NULL));
    size_t total = cap * 3 + 11;
    int64_t *data = calloc(total, sizeof(*data));
    uint32_t *offsets = calloc(total + 1, sizeof(*offsets));
    assert(data && offsets);
    for (size_t i = 0; i < total; ++i) data[i] = (int64_t)i;
    for (size_t i = 0; i < 4; ++i) {
        uint64_t n = i % 2 ? 0 : total;
        OK(bloodduck_bulk_group(b, 0, 1, &n, 1, NULL, 0, NULL));
        OK(bloodduck_bulk_group(b, 1, n, NULL, 0, NULL, 0, NULL));
        OK(bloodduck_bulk_i64(b, 2, n ? data : NULL, n, NULL));
        OK(bloodduck_bulk_binary(b, 3, 25, n, n ? (const uint8_t *)offsets : NULL, n ? (n+1)*4 : 0, false, 0,
                                 NULL, 0, NULL, 0, 0, NULL));
    }
    free(data);
    free(offsets);
    char sql[400];
    snprintf(sql, sizeof(sql), "SELECT count(*)=4 AND count_if(col1=[])=2 "
             "AND count_if(len(col1)=%zu AND col1[1].label='' AND col1[-1].n=%zu)=2 FROM __blood_input",
             total, total - 1);
    expect_true(sql, b);
    bloodduck_bulk_close(b);
}

int main(void) {
    environment *env;
    duckdb_v2_instance_handle db;
    OK(bloodduck_create(&env, NULL));
    OK(bloodduck_instance(env, 1, "64MB", true, false, &db, NULL));
    OK(bloodduck_attach(db, ":memory:", false, NULL));
    OK(duckdb_v2_connection_create(db, &conn, NULL));
    OK(duckdb_v2_connection_get_factory(conn, &factory, NULL));
    check_nested();
    check_nested_invalid();
    check_nested_validity();
    check_hidden_descendants();
    check_nested_sizes();
    check_invalid();
    check_types();
    check_decimals();
    check_temporal();
    check_binary();
    check_chunks();

    // Verify bloodduck_bulk_reset and bloodduck_bulk_bind_named reuse buffers cleanly.
    {
        const int32_t types[] = {14};
        bulk_writer *rb = NULL;
        uint64_t rcap = 0;
        OK(bloodduck_bulk_create(factory, types, 1, &rb, &rcap, NULL));
        run("CREATE TABLE reused(x BIGINT)", NULL);
        const uint8_t cname[] = "x";
        for (int round = 0; round < 3; ++round) {
            int64_t vals[2] = {round * 10 + 1, round * 10 + 2};
            OK(bloodduck_bulk_i64(rb, 0, vals, 2, NULL));
            duckdb_v2_sql_statement_handle stmt = parse("INSERT INTO reused BY NAME SELECT * FROM __blood_input");
            OK(bloodduck_bulk_bind_named(rb, stmt, cname, sizeof(cname), NULL));
            duckdb_v2_result_handle res = NULL;
            idx_t chg = 0;
            OK(duckdb_v2_statement_execute(conn, stmt, NULL, NULL, 0, &res, NULL));
            OK(duckdb_v2_result_drain(res, &chg, NULL));
            assert(chg == 2);
            OK(duckdb_v2_result_destroy(&res));
            OK(duckdb_v2_sql_statement_destroy(&stmt));
            OK(bloodduck_bulk_reset(rb, NULL));
        }
        bloodduck_bulk_close(rb);
        expect_true("SELECT count(*)=6 AND sum(x)=69 FROM reused", NULL);
    }

    OK(duckdb_v2_connection_destroy(&conn));
    OK(duckdb_v2_instance_destroy(&db));
    bloodduck_release(env);
    return 0;
}
