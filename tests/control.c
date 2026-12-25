// Race controls and connects against close. DuckDB is linked for real; the
// wrappers share this translation unit so that sanitizer builds instrument them.
#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <time.h>
#include "../pkg/duckdb/src/bridge.c"
#include "../pkg/duckdb/src/params.c"

#define OK(call) do { int code_ = (call); if (code_) { \
    fprintf(stderr, "%s:%d: %s failed (%d)\n", __FILE__, __LINE__, #call, code_); abort(); } } while (0)

enum { WORKERS = 4, DATABASES = 60, SESSIONS = 2000 };

// Stands in for the pool's Shared<Database>: the last user closes it.
typedef struct {
    environment *env;
    duckdb_v2_instance_handle handle;
    atomic_int users;
} database;

typedef struct {
    environment *env;
    connection_owner *owner;
} session;

static _Atomic uint64_t current;
static atomic_bool done;
static atomic_size_t reached, missed, connected;

// Spinning on a stale id would starve the thread that publishes the next one.
static void pause_briefly(void) { nanosleep(&(struct timespec){0, 1000}, NULL); }

static void open_database(database *db) {
    OK(bloodduck_create(&db->env, NULL));
    OK(bloodduck_instance(db->env, 1, "64MB", true, false, &db->handle, NULL));
    OK(bloodduck_attach(db->handle, ":memory:", false, NULL));
    atomic_init(&db->users, 1);
}

static void leave(database *db) {
    if (atomic_fetch_sub(&db->users, 1) != 1) return;
    OK(duckdb_v2_instance_destroy(&db->handle));
    bloodduck_release(db->env);
}

static session connect_to(database *db) {
    duckdb_v2_connection_handle conn;
    connection_owner *owner;
    OK(duckdb_v2_connection_create(db->handle, &conn, NULL));
    OK(bloodduck_owner_create(conn, &owner));
    bloodduck_retain(db->env);
    return (session){db->env, owner};
}

static void disconnect(session s) {
    bloodduck_owner_release(s.owner);
    bloodduck_release(s.env);
}

static uint64_t publish(session s) {
    uint64_t id, again;
    OK(bloodduck_owner_token(s.owner, s.env, &id));
    OK(bloodduck_owner_token(s.owner, s.env, &again));
    assert(id && id == again);
    atomic_store(&current, id);
    return id;
}

static bool alive(uint64_t id) {
    connection_owner *owner;
    duckdb_v2_connection_handle conn;
    if (!bloodduck_owner_find(id, &owner, &conn)) return false;
    bloodduck_owner_release(owner);
    return true;
}

static void *controlling(void *arg) {
    (void)arg;
    while (!atomic_load(&done)) {
        connection_owner *owner;
        duckdb_v2_connection_handle conn;
        bool live = bloodduck_owner_find(atomic_load(&current), &owner, &conn);
        atomic_fetch_add(live ? &reached : &missed, 1);
        if (!live) { pause_briefly(); continue; }
        double percent;
        uint64_t processed, total;
        OK(bloodduck_interrupt(owner, NULL));
        OK(duckdb_v2_connection_progress_get(conn, &percent, &processed, &total, NULL));
        bloodduck_owner_release(owner);
    }
    return NULL;
}

static duckdb_v2_sql_statement_handle parse(session s, const char *sql) {
    duckdb_v2_statement_iterator_handle it = NULL;
    duckdb_v2_sql_statement_handle stmt = NULL;
    OK(duckdb_v2_parse_sql(s.owner->handle, sql, true, &it, NULL));
    OK(duckdb_v2_statement_iterator_next(it, &stmt, NULL));
    duckdb_v2_statement_iterator_destroy(&it);
    assert(stmt);
    return stmt;
}

// Interrupt a running query while the shield is up, then after it is down.
static void check_shield(void) {
    database db;
    open_database(&db);
    session s = connect_to(&db);
    duckdb_v2_sql_statement_handle query = parse(s, "SELECT * FROM range(100000000)");
    const char *control[] = {"BEGIN", "COMMIT", "ROLLBACK"};
    assert(!bloodduck_shield(s.owner, query));
    for (int i = 0; i < 3; ++i) {
        duckdb_v2_sql_statement_handle stmt = parse(s, control[i]);
        duckdb_v2_result_handle result = NULL;
        duckdb_v2_data_chunk_handle chunk = NULL;
        OK(duckdb_v2_statement_execute(s.owner->handle, query, NULL, NULL, 0, &result, NULL));
        assert(bloodduck_shield(s.owner, stmt));
        OK(bloodduck_interrupt(s.owner, NULL));
        OK(duckdb_v2_result_fetch_chunk(result, &chunk, NULL));
        assert(chunk);
        duckdb_v2_data_chunk_destroy(&chunk);
        bloodduck_unshield(s.owner);
        OK(bloodduck_interrupt(s.owner, NULL));
        int32_t code;
        do {
            code = duckdb_v2_result_fetch_chunk(result, &chunk, NULL);
            assert(code || chunk);
            duckdb_v2_data_chunk_destroy(&chunk);
        } while (!code);
        assert(code == DUCKDB_V2_ERROR_RUNTIME_INTERRUPT);
        duckdb_v2_result_destroy(&result);
        duckdb_v2_sql_statement_destroy(&stmt);
    }
    duckdb_v2_sql_statement_destroy(&query);
    disconnect(s);
    leave(&db);
}

// Close sessions while other threads use their control. Any of them may drop
// the last reference.
static void check_controls(void) {
    pthread_t threads[WORKERS];
    database db;
    open_database(&db);
    for (int i = 0; i < WORKERS; ++i) OK(pthread_create(&threads[i], NULL, controlling, NULL));
    for (int i = 0; i < SESSIONS; ++i) {
        session s = connect_to(&db);
        size_t seen = atomic_load(&reached);
        publish(s);
        // End half of the sessions just as an interrupt lands.
        for (int n = 0; i % 2 && n < 1000000 && atomic_load(&reached) == seen; ++n) {}
        disconnect(s);
    }
    leave(&db);
    atomic_store(&done, true);
    for (int i = 0; i < WORKERS; ++i) OK(pthread_join(threads[i], NULL));
    assert(atomic_load(&reached) && atomic_load(&missed));
    assert(!sessions && !root.owners && !root.env);
}

static void *connecting(void *arg) {
    session s = connect_to(arg);
    leave(arg);
    uint64_t id;
    OK(bloodduck_owner_token(s.owner, s.env, &id));
    assert(alive(id));
    disconnect(s);
    assert(!alive(id));
    atomic_fetch_add(&connected, 1);
    return NULL;
}

// Close the database while connects are still in progress.
static void check_shutdown(void) {
    for (int i = 0; i < DATABASES; ++i) {
        pthread_t threads[WORKERS];
        database db;
        open_database(&db);
        for (int j = 0; j < WORKERS; ++j) {
            atomic_fetch_add(&db.users, 1);
            OK(pthread_create(&threads[j], NULL, connecting, &db));
        }
        if (i % 2) nanosleep(&(struct timespec){0, 200000}, NULL);
        leave(&db);
        for (int j = 0; j < WORKERS; ++j) OK(pthread_join(threads[j], NULL));
        assert(!sessions && !root.owners && !root.env);
    }
    assert(atomic_load(&connected) == WORKERS * DATABASES);
}

// Ids run out instead of wrapping round to an old one.
static void check_exhaustion(void) {
    database db;
    open_database(&db);
    session last = connect_to(&db), none = connect_to(&db);
    uint64_t id;
    next_id = UINT64_MAX;
    assert(publish(last) == UINT64_MAX && !next_id);
    assert(bloodduck_owner_token(none.owner, none.env, &id) == -1 && !id);
    assert(alive(UINT64_MAX) && !alive(0));
    disconnect(last);
    disconnect(none);
    leave(&db);
    assert(!sessions && !root.owners && !root.env);
}

int main(void) {
    check_shield();
    check_controls();
    check_shutdown();
    check_exhaustion();
    printf("controls reached %zu live and %zu closed sessions\n", atomic_load(&reached), atomic_load(&missed));
    return 0;
}
