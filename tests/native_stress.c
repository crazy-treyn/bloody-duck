// The wrappers intentionally share a translation unit with these probes so
// sanitizer builds instrument every driver call, including cleanup paths.
#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <unistd.h>
#include "../pkg/duckdb/src/bridge.c"
#include "../pkg/duckdb/src/params.c"
#include "../pkg/duckdb/src/columns.c"
#include "../pkg/duckdb/src/arrow.c"
#include "../pkg/duckdb/src/nested.c"

#define OK(call) do { int code_ = (call); if (code_) { \
    fprintf(stderr, "%s:%d: %s failed (%d)\n", __FILE__, __LINE__, #call, code_); abort(); } } while (0)

typedef struct {
    environment *env;
    connection_owner *owner;
} session;

static session retain(session s) {
    bloodduck_retain(s.env);
    bloodduck_owner_retain(s.owner);
    return s;
}

static void release(session s) {
    bloodduck_owner_release(s.owner);
    bloodduck_release(s.env);
}

// Mimic Database.close before using its connection.
static session connect_and_close(environment *env, duckdb_v2_instance_handle db) {
    duckdb_v2_connection_handle conn;
    connection_owner *owner;
    OK(duckdb_v2_connection_create(db, &conn, NULL));
    OK(bloodduck_owner_create(conn, &owner));
    bloodduck_retain(env);
    OK(duckdb_v2_instance_destroy(&db));
    bloodduck_release(env);
    return (session){env, owner};
}

static duckdb_v2_sql_statement_handle parse(session s, const char *sql) {
    duckdb_v2_statement_iterator_handle it;
    duckdb_v2_sql_statement_handle stmt;
    OK(duckdb_v2_parse_sql(s.owner->handle, sql, true, &it, NULL));
    OK(duckdb_v2_statement_iterator_next(it, &stmt, NULL));
    OK(duckdb_v2_statement_iterator_destroy(&it));
    assert(stmt);
    return stmt;
}

static void check_error(int code, int expected, duckdb_v2_error_info_handle *err) {
    if (code != expected) {
        fprintf(stderr, "Expected DuckDB error %d, got %d\n", expected, code);
        abort();
    }
    size_t len = bloodduck_message(*err, NULL, 0);
    assert(len > 0);
    uint8_t *text = malloc(len);
    assert(text);
    assert(bloodduck_message(*err, text, len) == len);
    OK(duckdb_v2_error_info_destroy(err));
    assert(!*err && text[0]);
    free(text);
}

static void check_answer(duckdb_v2_result_handle result) {
    batch *b;
    idx_t width, rows;
    int64_t total;
    OK(bloodduck_batch_create(result, &b, &width, NULL));
    OK(bloodduck_next_batch(b, result, &rows, NULL));
    assert(width == 1 && rows == 1);
    OK(bloodduck_sum(b, 0, &total));
    assert(total == 42);
    OK(bloodduck_next_batch(b, result, &rows, NULL));
    assert(!rows && bloodduck_sum(b, 0, &total) != 0);
    bloodduck_batch_free(b);
    OK(duckdb_v2_result_destroy(&result));
}

// Drop the parent before binding, then drop the statement before fetching.
static void check_prepared(session connection) {
    duckdb_v2_factory_handle factory;
    duckdb_v2_prepared_statement_handle prepared;
    duckdb_v2_sql_statement_handle sql = parse(connection,
        "SELECT CASE WHEN $x::BIGINT IS NULL THEN octet_length($s::BLOB) + 39 ELSE 0 END");
    OK(duckdb_v2_connection_get_factory(connection.owner->handle, &factory, NULL));
    OK(duckdb_v2_prepared_statement_create(connection.owner->handle, sql, false, &prepared, NULL));
    OK(duckdb_v2_sql_statement_destroy(&sql));
    session statement = retain(connection);
    release(connection);

    duckdb_v2_value_handle values[2];
    duckdb_v2_result_handle result = NULL;
    const uint8_t names[] = "s\0x";
    const uint8_t bytes[] = {'a', 0, 'b'};
    OK(bloodduck_bind_bytes(factory, true, bytes, sizeof(bytes), &values[0], NULL));
    OK(bloodduck_bind_null(factory, &values[1], NULL));
    assert(bloodduck_run_named(prepared, names, sizeof(names) - 1, values, 2, &result, NULL) == -2);
    assert(!result);
    OK(bloodduck_run_named(prepared, names, sizeof(names), values, 2, &result, NULL));
    OK(duckdb_v2_value_destroy(&values[0]));
    OK(duckdb_v2_value_destroy(&values[1]));
    session cursor = retain(statement);
    OK(duckdb_v2_prepared_statement_destroy(&prepared));
    release(statement);
    check_answer(result);
    release(cursor);
}

static void check_arrow(session s, bool early) {
    arrow_reader *reader = NULL;
    duckdb_v2_error_info_handle err = NULL;
    duckdb_v2_sql_statement_handle stmt = parse(s, "SELECT * FROM nonexistent_table");
    idx_t width, rows;
    int code = bloodduck_arrow_open(s.owner->handle, stmt, 31, &reader, &width, &err);
    check_error(code, DUCKDB_V2_ERROR_DATABASE_CATALOG, &err);
    assert(!reader);
    OK(duckdb_v2_sql_statement_destroy(&stmt));

    stmt = parse(s, "SELECT i, CASE WHEN i % 3 > 0 THEN 'item' END FROM range(149) t(i)");
    OK(bloodduck_arrow_open(s.owner->handle, stmt, 31, &reader, &width, NULL));
    OK(duckdb_v2_sql_statement_destroy(&stmt));
    assert(width == 2);
    int64_t next = 0;
    for (;;) {
        OK(bloodduck_arrow_next(reader, &rows, NULL));
        if (!rows) break;
        assert(rows <= 31);
        int64_t values[31];
        uint8_t validity[4];
        assert(bloodduck_arrow_copy(reader, (idx_t[]){0}, 1, 3, (uint8_t *)values, sizeof(values)) == rows * sizeof(*values));
        idx_t bytes = bloodduck_arrow_copy(reader, (idx_t[]){1}, 1, 2, validity, sizeof(validity));
        assert(!bytes || bytes == (rows + 7) / 8);
        for (idx_t i = 0; i < rows; i++, next++) {
            assert(values[i] == next);
            bool present = !bytes || ((validity[i / 8] >> (i % 8)) & 1);
            assert(present == (next % 3 != 0));
        }
        if (early) break;
    }
    assert(early ? (next > 0 && next < 149) : next == 149);
    bloodduck_arrow_close(reader);
}

enum { WORKERS = 3, ROUNDS = 6 };
static pthread_barrier_t gate;
static atomic_int winners[ROUNDS];

static void sync_workers(void) {
    int rc = pthread_barrier_wait(&gate);
    assert(!rc || rc == PTHREAD_BARRIER_SERIAL_THREAD);
}

// Keep the winning database open until all other attaches have returned.
// Failed contenders must still be able to use independent in-memory databases.
static void *contend(void *path) {
    for (int i = 0; i < ROUNDS; ++i) {
        environment *env;
        duckdb_v2_instance_handle db;
        duckdb_v2_error_info_handle err = NULL;
        sync_workers();
        OK(bloodduck_create(&env, NULL));
        OK(bloodduck_instance(env, 1, "64MB", true, false, &db, NULL));
        sync_workers();
        int code = bloodduck_attach(db, path, false, &err);
        if (code) {
            check_error(code, DUCKDB_V2_ERROR_RESOURCE_IN_USE, &err);
            OK(bloodduck_attach(db, ":memory:", false, NULL));
        } else {
            atomic_fetch_add(&winners[i], 1);
        }
        sync_workers();
        session s = connect_and_close(env, db);
        check_arrow(s, i % 2 == 0);
        check_prepared(s);
    }
    return NULL;
}

static void *interrupt(void *arg) {
    session control = *(session *)arg;
    double percent;
    uint64_t done, total;
    assert(!bloodduck_reserve(control.owner));
    OK(duckdb_v2_connection_progress_get(control.owner->handle, &percent, &done, &total, NULL));
    assert(percent == -1 || (percent >= 0 && percent <= 100));
    OK(duckdb_v2_connection_interrupt(control.owner->handle, NULL));
    release(control);
    return NULL;
}

static void check_interrupt(session s) {
    duckdb_v2_sql_statement_handle stmt = parse(s, "SELECT i FROM range(1000000000) t(i)");
    duckdb_v2_result_handle result;
    OK(duckdb_v2_statement_execute(s.owner->handle, stmt, NULL, NULL, 0, &result, NULL));
    OK(duckdb_v2_sql_statement_destroy(&stmt));
    batch *b;
    idx_t width, rows;
    OK(bloodduck_batch_create(result, &b, &width, NULL));
    OK(bloodduck_next_batch(b, result, &rows, NULL));
    assert(rows && width == 1);

    assert(bloodduck_reserve(s.owner));
    session control = retain(s);
    pthread_t thread;
    OK(pthread_create(&thread, NULL, interrupt, &control));
    duckdb_v2_error_info_handle err = NULL;
    int code;
    do {
        code = bloodduck_next_batch(b, result, &rows, &err);
    } while (!code && rows);
    OK(pthread_join(thread, NULL));
    check_error(code, DUCKDB_V2_ERROR_RUNTIME_INTERRUPT, &err);
    assert(!rows && !b->length);
    bloodduck_batch_free(b);
    OK(duckdb_v2_result_destroy(&result));
    bloodduck_unreserve(s.owner);
    assert(bloodduck_reserve(s.owner));
    bloodduck_unreserve(s.owner);

    stmt = parse(s, "SELECT 42::BIGINT");
    OK(duckdb_v2_statement_execute(s.owner->handle, stmt, NULL, NULL, 0, &result, NULL));
    OK(duckdb_v2_sql_statement_destroy(&stmt));
    check_answer(result);
    release(s);
}

// Check sizing calls, partial buffers, canonical encoding, and exact child
// types while repeatedly crossing the same live connection's factory.
static void check_values(session s) {
    duckdb_v2_factory_handle factory;
    OK(duckdb_v2_connection_get_factory(s.owner->handle, &factory, NULL));
    uint8_t data[4097], decoded[4097];
    for (size_t i = 0; i < sizeof(data); ++i) data[i] = (uint8_t)(i + 1);
    for (size_t i = 1; i <= 2000; ++i) {
        duckdb_v2_error_info_handle err = NULL;
        duckdb_v2_value_handle num = NULL, bits = NULL, text = NULL, tmp = NULL, cast = NULL, group = NULL;
        data[0] = (uint8_t)(i % 255 + 1);
        size_t width = 1 + i * 987 % sizeof(data);
        OK(bloodduck_bind_bignum(factory, data, width, i % 2, &num, &err));
        bool negative = false;
        idx_t n = 0;
        OK(bloodduck_decode_bignum(num, NULL, 0, &n, &negative, &err));
        assert(negative == (bool)(i % 2) && n == width);
        if (n > 1) {
            memset(decoded, 42, width);
            int status = bloodduck_decode_bignum(num, decoded, n - 1, &n, &negative, &err);
            check_error(status, DUCKDB_V2_ERROR_INPUT_OBJECT_SIZE, &err);
            for (size_t j = 0; j < width; ++j) assert(decoded[j] == 42);
        }
        OK(bloodduck_decode_bignum(num, decoded, n, &n, &negative, &err));
        assert(n == width && !memcmp(decoded, data, width) && negative == (bool)(i % 2));
        data[0] = 0;
        int status = bloodduck_bind_bignum(factory, data, 2, false, &tmp, &err);
        check_error(status, DUCKDB_V2_ERROR_INPUT_INVALID, &err);
        assert(!tmp);
        status = bloodduck_bind_bignum(factory, data, 1, true, &tmp, &err);
        check_error(status, DUCKDB_V2_ERROR_INPUT_INVALID, &err);
        assert(!tmp);
        static const uint8_t pattern[] = "000001000111101011";
        OK(bloodduck_bind_bit(factory, pattern, sizeof(pattern) - 1, &bits, &err));
        OK(bloodduck_cast_text(s.owner, bits, &cast, &err));
        OK(bloodduck_value_bytes(cast, false, decoded, sizeof(decoded), &n, &err));
        assert(n == sizeof(pattern) - 1 && !memcmp(decoded, pattern, n));
        OK(bloodduck_bind_bytes(factory, false, (const uint8_t *)"zero\0mid", 8, &text, &err));
        duckdb_v2_value_handle mixed[] = {bits, num, text};
        assert(bloodduck_bind_list(factory, false, NULL, mixed, 3, &tmp, &err) == -2);
        assert(!tmp && !err);
        static const uint8_t names[] = "bits\0num\0text";
        OK(bloodduck_bind_struct(factory, names, sizeof(names), mixed, 3, &group, &err));
        duckdb_v2_logical_type_handle type = NULL;
        OK(duckdb_v2_value_get_logical_type(group, &type, &err));
        duckdb_v2_value_handle groups[] = {group, group};
        OK(bloodduck_bind_list(factory, true, type, groups, 2, &tmp, &err));
        OK(duckdb_v2_logical_type_destroy(&type));
        OK(duckdb_v2_value_destroy(&num));
        OK(duckdb_v2_value_destroy(&bits));
        OK(duckdb_v2_value_destroy(&text));
        OK(duckdb_v2_value_destroy(&cast));
        OK(duckdb_v2_value_destroy(&group));
        OK(duckdb_v2_value_destroy(&tmp));
    }
}

static void check_deferred_schema(session s) {
    const char sql[] = "PIVOT (VALUES ('A',1::BIGINT),('B',2::BIGINT)) t(k,n) ON k USING max(n)";
    for (int early = 0; early <= 1; ++early) {
        duckdb_v2_error_info_handle err = NULL;
        duckdb_v2_sql_statement_handle stmt = parse(s, sql);
        duckdb_v2_result_handle result = NULL;
        OK(duckdb_v2_statement_execute(s.owner->handle, stmt, NULL, NULL, 0, &result, &err));
        batch *b = NULL;
        idx_t width, rows;
        OK(bloodduck_batch_create(result, &b, &width, &err));
        assert(width == 2 && !err && b->length == 0);
        if (!early) {
            int64_t total;
            OK(bloodduck_next_batch(b, result, &rows, &err));
            OK(bloodduck_sum(b, 1, &total));
            assert(rows == 1 && total == 2);
            OK(bloodduck_next_batch(b, result, &rows, &err));
            assert(!rows);
        }
        bloodduck_batch_free(b);
        OK(duckdb_v2_result_destroy(&result));
        OK(duckdb_v2_sql_statement_destroy(&stmt));

        stmt = parse(s, sql);
        arrow_reader *r = NULL;
        OK(bloodduck_arrow_open(s.owner->handle, stmt, 32, &r, &width, &err));
        assert(width == 2 && !err);
        assert(bloodduck_arrow_copy(r, (idx_t[]){0}, 1, 3, NULL, 0) == UINT64_MAX);
        if (!early) {
            OK(bloodduck_arrow_next(r, &rows, &err));
            int64_t value = 0;
            assert(rows == 1 && bloodduck_arrow_copy(r, (idx_t[]){0}, 1, 3, (uint8_t *)&value, 8) == 8 && value == 1);
            OK(bloodduck_arrow_next(r, &rows, &err));
            assert(!rows);
        }
        bloodduck_arrow_close(r);
        OK(duckdb_v2_sql_statement_destroy(&stmt));
    }
}

int main(void) {
    // The runner supplies a fresh, private working directory.
    environment *env;
    duckdb_v2_instance_handle db;
    OK(bloodduck_create(&env, NULL));
    OK(bloodduck_instance(env, 1, "64MB", true, false, &db, NULL));
    OK(bloodduck_attach(db, "sales.duckdb", false, NULL));
    session s = connect_and_close(env, db);
    check_values(s);
    check_deferred_schema(s);
    check_interrupt(s);
    assert(!root.owners && !root.env);

    OK(symlink("sales.duckdb", "alias.duckdb"));
    char *paths[WORKERS] = {"sales.duckdb", "./sales.duckdb", "alias.duckdb"};
    pthread_t workers[WORKERS];
    OK(pthread_barrier_init(&gate, NULL, WORKERS));
    for (int i = 0; i < WORKERS; ++i) OK(pthread_create(&workers[i], NULL, contend, paths[i]));
    for (int i = 0; i < WORKERS; ++i) OK(pthread_join(workers[i], NULL));
    OK(pthread_barrier_destroy(&gate));
    for (int i = 0; i < ROUNDS; ++i) assert(atomic_load(&winners[i]) == 1);
    assert(!root.owners && !root.env);

    // Verify bloodduck_release handles leaked instances without losing root.env,
    // and bloodduck_free_instance destroys root.env once the last instance closes.
    OK(bloodduck_create(&env, NULL));
    OK(bloodduck_instance(env, 1, "64MB", false, false, &db, NULL));
    bloodduck_release(env);
    assert(!root.owners && root.env);
    OK(bloodduck_free_instance(&db));
    assert(!root.owners && !root.env);
    return 0;
}
