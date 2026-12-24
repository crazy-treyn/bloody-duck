// Direct, statically linked DuckDB v2 reference. No Blood driver calls.
#define _POSIX_C_SOURCE 200809L
#define DUCKDB_V2_API_ALLOW_UNSTABLE 1
#include <duckdb_static_extension.h>
#include <duckdb_v2.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

extern int32_t duckdb_extension_core_functions_describe(duckdb_extension_descriptor *);

#define CHECK(call) do { int code = (call); if (code) { \
    fprintf(stderr, "%s failed (%d)\n", #call, code); exit(1); } } while (0)

static uint64_t now_ns(void) {
    struct timespec t;
    CHECK(clock_gettime(CLOCK_MONOTONIC, &t));
    return (uint64_t)t.tv_sec * 1000000000 + t.tv_nsec;
}

static duckdb_v2_result_handle execute(duckdb_v2_connection_handle conn, const char *sql) {
    duckdb_v2_statement_iterator_handle it;
    duckdb_v2_sql_statement_handle stmt, extra;
    duckdb_v2_result_handle result;
    CHECK(duckdb_v2_parse_sql(conn, sql, true, &it, NULL));
    CHECK(duckdb_v2_statement_iterator_next(it, &stmt, NULL));
    CHECK(duckdb_v2_statement_iterator_next(it, &extra, NULL));
    CHECK(!stmt || extra);
    CHECK(duckdb_v2_statement_iterator_destroy(&it));
    CHECK(duckdb_v2_statement_execute(conn, stmt, NULL, NULL, 0, &result, NULL));
    CHECK(duckdb_v2_sql_statement_destroy(&stmt));
    return result;
}

static int64_t scan(duckdb_v2_connection_handle conn) {
    duckdb_v2_result_handle result = execute(conn, "SELECT i FROM range(1000000) t(i)");
    duckdb_v2_schema_handle schema;
    duckdb_v2_identifier_t name;
    duckdb_v2_logical_type_handle type;
    DUCKDB_V2_LOGICAL_TYPE_ID id;
    idx_t width;
    CHECK(duckdb_v2_result_get_schema(result, &schema, NULL));
    CHECK(duckdb_v2_schema_get_count(schema, &width, NULL));
    CHECK(duckdb_v2_schema_get_field(schema, 0, &name, &type, NULL));
    CHECK(duckdb_v2_logical_type_get_id(type, &id, NULL));
    CHECK(width != 1 || id != DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT);

    idx_t rows = 0;
    int64_t sum = 0;
    for (;;) {
        duckdb_v2_data_chunk_handle chunk;
        CHECK(duckdb_v2_result_fetch_chunk(result, &chunk, NULL));
        if (!chunk) break;
        duckdb_v2_vector_handle vector;
        DUCKDB_V2_VECTOR_TYPE encoding;
        duckdb_v2_vector_view v;
        idx_t size;
        CHECK(duckdb_v2_data_chunk_get_size(chunk, &size, NULL));
        CHECK(duckdb_v2_data_chunk_get_vector(chunk, 0, &vector, NULL));
        CHECK(duckdb_v2_vector_get_vector_type(vector, &encoding, NULL));
        if (encoding == DUCKDB_V2_VECTOR_TYPE_OTHER) CHECK(duckdb_v2_vector_flatten(vector, NULL));
        CHECK(duckdb_v2_vector_get_view(vector, &v, NULL));
        CHECK(size != v.count);
        const int64_t *values = v.data;
        __int128 subtotal = 0;
        for (idx_t row = 0; row < size; row++) {
            idx_t i = v.sel ? v.sel[row] : row;
            if (!v.validity || ((v.validity[i / 64] >> (i % 64)) & 1)) subtotal += values[i];
        }
        CHECK(subtotal > INT64_MAX || subtotal < INT64_MIN);
        CHECK(__builtin_add_overflow(sum, (int64_t)subtotal, &sum));
        rows += size;
        CHECK(duckdb_v2_data_chunk_destroy(&chunk));
    }
    CHECK(duckdb_v2_schema_destroy(&schema));
    CHECK(duckdb_v2_result_destroy(&result));
    CHECK(rows != 1000000);
    return sum;
}

int main(void) {
    duckdb_v2_environment_handle env;
    duckdb_v2_instance_handle db;
    duckdb_v2_connection_handle conn;
    duckdb_v2_str path = {":memory:", 8};
    CHECK(duckdb_register_static_extension(duckdb_extension_core_functions_describe));
    CHECK(duckdb_v2_environment_create(&env, NULL));
    CHECK(duckdb_v2_instance_create(env, &db, NULL));
    CHECK(duckdb_v2_instance_attach(db, NULL, &path, NULL, true, NULL));
    CHECK(duckdb_v2_connection_create(db, &conn, NULL));
    duckdb_v2_result_handle setup = execute(conn, "SET threads = 1");
    idx_t changed;
    CHECK(duckdb_v2_result_drain(setup, &changed, NULL));
    CHECK(duckdb_v2_result_destroy(&setup));

    uint64_t samples[25];
    for (int i = 0; i < 30; i++) {
        uint64_t before = now_ns();
        int64_t sum = scan(conn);
        uint64_t elapsed = now_ns() - before;
        CHECK(sum != 499999500000LL);
        if (i >= 5) samples[i - 5] = elapsed;
    }
    for (int i = 0; i < 25; i++) printf("%" PRIu64 "\n", samples[i]);
    CHECK(duckdb_v2_connection_destroy(&conn));
    CHECK(duckdb_v2_instance_destroy(&db));
    CHECK(duckdb_v2_environment_destroy(&env));
    return 0;
}
