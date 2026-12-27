#include "bridge.h"
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

// DuckDB retains the prepared plan's context, but the factory used for
// its parameters is borrowed from the connection. Keep both alive.
typedef struct connection_owner {
    duckdb_v2_connection_handle handle;
    atomic_size_t refs;
    atomic_bool reserved;
    atomic_bool poisoned;
    // Live statements, cursors, batches and streams. Blood pins them to their
    // thread, yet the connection itself can move. While any exist, only their
    // thread may use the connection. See bloodduck_enter.
    atomic_size_t children;
    atomic_uintptr_t home;
    // Set before the first token is published. A control in mid-call can drop
    // the last reference, so the owner then holds the environment itself.
    environment *env;
    // While shielded, interrupts do nothing. Both are guarded by this lock.
    mutex cancel;
    bool shielded;
    // The newest open SELECT, borrowed from its cursor or stream. DuckDB starts no
    // statement while an older one is unfinished. Other statements finish before
    // their result is returned, so they hold no lock. Only the home thread uses these.
    duckdb_v2_result_handle result;
    duckdb_v2_arrow_result_handle arrow;
    // Guarded by sessions_lock. Zero while unlisted.
    uint64_t id;
    struct connection_owner *next;
} connection_owner;

// Sessions that a Control can find by number. The lock is never held across a
// DuckDB call or together with the environment lock.
static mutex sessions_lock = MUTEX_INIT;
static connection_owner *sessions;
// Never reused, so a stale number cannot reach a newer session. Zero means exhausted.
static uint64_t next_id = 1;

// The address of a thread-local is unique among live threads.
static uintptr_t thread_key(void) {
    static _Thread_local char key;
    return (uintptr_t)&key;
}

int32_t bloodduck_owner_create(duckdb_v2_connection_handle conn, connection_owner **out) {
    if (!out) {
        duckdb_v2_connection_destroy(&conn);
        return -2;
    }
    connection_owner *owner = calloc(1, sizeof(*owner));
    if (!owner || mutex_init(&owner->cancel)) {
        free(owner);
        duckdb_v2_connection_destroy(&conn);
        return -1;
    }
    owner->handle = conn;
    atomic_init(&owner->refs, 1);
    atomic_init(&owner->reserved, false);
    atomic_init(&owner->poisoned, false);
    atomic_init(&owner->children, 0);
    atomic_init(&owner->home, thread_key());
    *out = owner;
    return 0;
}

void bloodduck_owner_retain(connection_owner *owner) {
    if (!owner) return;
    atomic_fetch_add_explicit(&owner->refs, 1, memory_order_relaxed);
}

static void unlist(connection_owner *owner) {
    lock(&sessions_lock);
    connection_owner **at = &sessions;
    while (*at && *at != owner) at = &(*at)->next;
    if (*at) *at = owner->next;
    unlock(&sessions_lock);
}

void bloodduck_owner_release(connection_owner *owner) {
    if (!owner) return;
    if (atomic_fetch_sub_explicit(&owner->refs, 1, memory_order_acq_rel) == 1) {
        environment *env = owner->env;
        if (env) unlist(owner);
        duckdb_v2_connection_destroy(&owner->handle);
        mutex_destroy(&owner->cancel);
        free(owner);
        if (env) bloodduck_release(env);
    }
}

// Only the task using the connection calls this.
int32_t bloodduck_owner_token(connection_owner *owner, environment *env, uint64_t *id) {
    if (!owner || !env || !id) return -2;
    if (!owner->env) {
        bloodduck_retain(env);
        owner->env = env;
    }
    lock(&sessions_lock);
    if (!owner->id && next_id) {
        owner->id = next_id++;
        owner->next = sessions;
        sessions = owner;
    }
    *id = owner->id;
    unlock(&sessions_lock);
    return *id ? 0 : -1;
}

// Take a reference to a live session. An owner is unlisted before it is freed, so
// refs can be read here even while another thread drops the last one.
bool bloodduck_owner_find(uint64_t id, connection_owner **out, duckdb_v2_connection_handle *handle) {
    if (!id || !out || !handle) return false;
    lock(&sessions_lock);
    connection_owner *owner = sessions;
    while (owner && owner->id != id) owner = owner->next;
    size_t refs = owner ? atomic_load(&owner->refs) : 0;
    while (refs && !atomic_compare_exchange_weak(&owner->refs, &refs, refs + 1)) {}
    unlock(&sessions_lock);
    if (!refs) return false;
    *out = owner;
    *handle = owner->handle;
    return true;
}

void bloodduck_child_retain(connection_owner *owner) {
    if (!owner) return;
    bloodduck_owner_retain(owner);
    atomic_fetch_add_explicit(&owner->children, 1, memory_order_release);
}

// Call after destroying the child's native handles. The release store publishes
// that work to the next thread that enters.
void bloodduck_child_release(connection_owner *owner) {
    if (!owner) return;
    atomic_fetch_sub_explicit(&owner->children, 1, memory_order_release);
    bloodduck_owner_release(owner);
}

// Claim the connection for this thread, or refuse while another thread holds
// children. Only the connection's sole user or a thread with a child calls
// this, so nobody else can read or write home once children is zero. Moving a
// connection between threads goes through a channel, which orders home too.
// This needs a Blood task to stay on one thread: see the affinity test.
bool bloodduck_enter(connection_owner *owner) {
    if (!owner) return false;
    if (atomic_load_explicit(&owner->children, memory_order_acquire))
        return atomic_load_explicit(&owner->home, memory_order_relaxed) == thread_key();
    atomic_store_explicit(&owner->home, thread_key(), memory_order_relaxed);
    return true;
}

int32_t bloodduck_interrupt(connection_owner *owner, duckdb_v2_error_info_handle *err) {
    if (!owner) return -2;
    lock(&owner->cancel);
    int32_t code = owner->shielded ? 0 : duckdb_v2_connection_interrupt(owner->handle, err);
    unlock(&owner->cancel);
    return code;
}

// An interrupt during BEGIN, COMMIT or ROLLBACK would report failure although the
// statement took effect, or leave the transaction open. Shield them until they
// finish. Returns whether this statement needs bloodduck_unshield.
bool bloodduck_shield(connection_owner *owner, duckdb_v2_sql_statement_handle stmt) {
    if (!owner || !stmt) return false;
    DUCKDB_V2_STATEMENT_TYPE type;
    if (duckdb_v2_sql_statement_get_type(stmt, &type, NULL) || type != DUCKDB_V2_STATEMENT_TYPE_TRANSACTION)
        return false;
    lock(&owner->cancel);
    owner->shielded = true;
    unlock(&owner->cancel);
    return true;
}

void bloodduck_unshield(connection_owner *owner) {
    if (!owner) return;
    lock(&owner->cancel);
    owner->shielded = false;
    unlock(&owner->cancel);
}

void bloodduck_result_opened(connection_owner *owner, duckdb_v2_result_handle result) {
    if (!owner || !result) return;
    DUCKDB_V2_STATEMENT_TYPE type;
    if (!duckdb_v2_result_get_statement_type(result, &type, NULL) && type == DUCKDB_V2_STATEMENT_TYPE_SELECT)
        owner->result = result;
}

bool bloodduck_result_closing(connection_owner *owner, duckdb_v2_result_handle result, bool abort_active) {
    if (!owner || !result || owner->result != result) return false;
    if (abort_active) {
        lock(&owner->cancel);
        if (!owner->shielded) duckdb_v2_connection_interrupt(owner->handle, NULL);
        unlock(&owner->cancel);
    }
    owner->result = NULL;
    return true;
}

void bloodduck_arrow_opened(connection_owner *owner, duckdb_v2_arrow_result_handle result) {
    if (!owner || !result) return;
    DUCKDB_V2_STATEMENT_TYPE type;
    if (!duckdb_v2_arrow_result_get_statement_type(result, &type, NULL) && type == DUCKDB_V2_STATEMENT_TYPE_SELECT)
        owner->arrow = result;
}

bool bloodduck_arrow_closing(connection_owner *owner, duckdb_v2_arrow_result_handle result, bool abort_active) {
    if (!owner || !result || owner->arrow != result) return false;
    if (abort_active) {
        lock(&owner->cancel);
        if (!owner->shielded) duckdb_v2_connection_interrupt(owner->handle, NULL);
        unlock(&owner->cancel);
    }
    owner->arrow = NULL;
    return true;
}

// End a result that a cursor or stream still holds, so that ROLLBACK can run.
// The holder keeps its handle and reads the sticky interrupt error, or the end.
// Returns whether anything was left to read.
bool bloodduck_stop(connection_owner *owner) {
    if (!owner) return false;
    // A body can lend its connection to a thread that still holds children. Their
    // results are that thread's to read and close, so only interrupt them.
    if (!bloodduck_enter(owner)) {
        bloodduck_interrupt(owner, NULL);
        return true;
    }
    bool unread = false;
    if (owner->result || owner->arrow) duckdb_v2_connection_interrupt(owner->handle, NULL);
    while (owner->result) {
        duckdb_v2_data_chunk_handle chunk = NULL;
        int32_t code = duckdb_v2_result_fetch_chunk(owner->result, &chunk, NULL);
        if (code || chunk) unread = true;
        if (code || !chunk) owner->result = NULL;
        duckdb_v2_data_chunk_destroy(&chunk);
    }
    while (owner->arrow) {
        struct ArrowArray batch = {0};
        int32_t code = duckdb_v2_arrow_result_fetch_array(owner->arrow, &batch, NULL);
        if (code || batch.release) unread = true;
        if (code || !batch.release) owner->arrow = NULL;
        if (batch.release) batch.release(&batch);
    }
    return unread;
}

// Skip whitespace and comments, which DuckDB 2.0.1 keeps in a statement's text.
static const char *first_token(const char *p, const char *end) {
    while (p < end) {
        if (*p == ' ' || (*p >= '\t' && *p <= '\r')) {
            ++p;
        } else if (end - p > 1 && p[0] == '-' && p[1] == '-') {
            while (p < end && *p != '\n' && *p != '\r') ++p;
        } else if (end - p > 1 && p[0] == '/' && p[1] == '*') {
            size_t depth = 0;
            do {
                bool open = end - p > 1 && p[0] == '/' && p[1] == '*';
                bool close = end - p > 1 && p[0] == '*' && p[1] == '/';
                depth += open;
                depth -= close;
                p += open || close ? 2 : 1;
            } while (depth && p < end);
        } else {
            break;
        }
    }
    return p;
}

// Could this statement commit? The kinds are BEGIN, START, COMMIT, END, ROLLBACK
// and ABORT. Text that starts with anything else counts as a commit.
bool bloodduck_may_commit(duckdb_v2_sql_statement_handle stmt) {
    if (!stmt) return false;
    DUCKDB_V2_STATEMENT_TYPE type;
    duckdb_v2_str text = {0};
    if (duckdb_v2_sql_statement_get_type(stmt, &type, NULL) || type != DUCKDB_V2_STATEMENT_TYPE_TRANSACTION)
        return false;
    if (duckdb_v2_sql_statement_get_text(stmt, &text, NULL) || !text.len) return true;
    const char *end = text.ptr + text.len, *p = first_token(text.ptr, end);
    return p == end || !strchr("bsraBSRA", *p);
}

int32_t bloodduck_factory(duckdb_v2_connection_handle conn, duckdb_v2_factory_handle *factory,
                          duckdb_v2_error_info_handle *err) {
    return duckdb_v2_connection_get_factory(conn, factory, err);
}

int32_t bloodduck_prepare(duckdb_v2_connection_handle conn, duckdb_v2_sql_statement_handle parsed,
                          bool strict, duckdb_v2_prepared_statement_handle *stmt,
                          duckdb_v2_error_info_handle *err) {
    return duckdb_v2_prepared_statement_create(conn, parsed, strict, stmt, err);
}

int32_t bloodduck_run_prepared(duckdb_v2_prepared_statement_handle stmt, const duckdb_v2_value_handle *values,
                               size_t count, duckdb_v2_result_handle *result, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_prepared_statement_execute(stmt, NULL, values, count, result, err);
}

int32_t bloodduck_free_prepared(duckdb_v2_prepared_statement_handle *stmt) {
    return stmt ? (int32_t)duckdb_v2_prepared_statement_destroy(stmt) : 0;
}

int32_t bloodduck_plan_cached(duckdb_v2_prepared_statement_handle stmt, bool *cached,
                              duckdb_v2_error_info_handle *err) {
    return duckdb_v2_prepared_statement_reuses_plan(stmt, cached, err);
}

int32_t bloodduck_bind_int(duckdb_v2_factory_handle f, int64_t x, duckdb_v2_value_handle *out,
                           duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_bigint(f, x, out, err);
}

int32_t bloodduck_bind_uint(duckdb_v2_factory_handle f, uint64_t x, duckdb_v2_value_handle *out,
                            duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_ubigint(f, x, out, err);
}

int32_t bloodduck_bind_real(duckdb_v2_factory_handle f, double x, duckdb_v2_value_handle *out,
                            duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_double(f, x, out, err);
}

int32_t bloodduck_bind_bool(duckdb_v2_factory_handle f, bool x, duckdb_v2_value_handle *out,
                            duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_bool(f, x, out, err);
}

int32_t bloodduck_bind_date(duckdb_v2_factory_handle f, int32_t x, duckdb_v2_value_handle *out,
                            duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_date(f, x, out, err);
}

int32_t bloodduck_bind_time(duckdb_v2_factory_handle f, int64_t x, duckdb_v2_value_handle *out,
                            duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_time(f, x, out, err);
}

int32_t bloodduck_bind_time_ns(duckdb_v2_factory_handle f, int64_t x, duckdb_v2_value_handle *out,
                               duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_time_ns(f, x, out, err);
}

int32_t bloodduck_bind_timestamp(duckdb_v2_factory_handle f, int64_t x, duckdb_v2_value_handle *out,
                                 duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_timestamp(f, x, out, err);
}

int32_t bloodduck_bind_timestamp_sec(duckdb_v2_factory_handle f, int64_t x, duckdb_v2_value_handle *out,
                                     duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_timestamp_sec(f, x, out, err);
}

int32_t bloodduck_bind_timestamp_ms(duckdb_v2_factory_handle f, int64_t x, duckdb_v2_value_handle *out,
                                    duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_timestamp_ms(f, x, out, err);
}

int32_t bloodduck_bind_timestamp_ns(duckdb_v2_factory_handle f, int64_t x, duckdb_v2_value_handle *out,
                                    duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_timestamp_ns(f, x, out, err);
}

int32_t bloodduck_bind_timestamp_tz(duckdb_v2_factory_handle f, int64_t x, duckdb_v2_value_handle *out,
                                    duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_timestamp_tz(f, x, out, err);
}

int32_t bloodduck_bind_timestamp_tz_ns(duckdb_v2_factory_handle f, int64_t x, duckdb_v2_value_handle *out,
                                       duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_timestamp_tz_ns(f, x, out, err);
}

int32_t bloodduck_bind_typed_null(duckdb_v2_factory_handle f, duckdb_v2_logical_type_handle ty,
                                  duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_null(f, ty, out, err);
}

int32_t bloodduck_bind_tuple(duckdb_v2_factory_handle f, const duckdb_v2_value_handle *values, size_t count,
                             duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_value_create_tuple(f, values, count, out, err);
}

int32_t bloodduck_bind_bytes(duckdb_v2_factory_handle factory, bool blob, const uint8_t *bytes,
                            size_t len, duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    if (len && !bytes) return -2;
    duckdb_v2_str view = {len ? (const char *)bytes : "", len};
    return blob ? duckdb_v2_value_create_blob(factory, &view, out, err)
                : duckdb_v2_value_create_varchar(factory, &view, out, err);
}

// v2 forbids constructing SQLNULL. Use the same default as SELECT NULL
// and allow the query to cast the parameter to a specific target type.
int32_t bloodduck_bind_null(duckdb_v2_factory_handle factory, duckdb_v2_value_handle *out,
                           duckdb_v2_error_info_handle *err) {
    duckdb_v2_logical_type_handle type = NULL;
    int32_t code = duckdb_v2_factory_create_type_from_id(
        factory, DUCKDB_V2_LOGICAL_TYPE_ID_INTEGER, NULL, NULL, 0, &type, err);
    if (code) return code;
    code = duckdb_v2_value_create_null(factory, type, out, err);
    duckdb_v2_logical_type_destroy(&type);
    return code;
}

// Names arrive as a contiguous sequence of nonempty NUL-terminated strings.
// Views remain borrowed only until DuckDB has copied its parameter map.
static bool identifier_views(const uint8_t *names, size_t length, duckdb_v2_identifier_t *views, size_t count) {
    if (!count) return length == 0;
    if (!names || !views) return false;
    size_t offset = 0;
    for (size_t i = 0; i < count; ++i) {
        if (offset >= length) return false;
        const uint8_t *start = names + offset;
        const uint8_t *end = memchr(start, 0, length - offset);
        if (!end || end == start) return false;
        views[i] = (duckdb_v2_identifier_t){(const char *)start, (idx_t)(end - start)};
        offset += views[i].len + 1;
    }
    return offset == length;
}

int32_t bloodduck_run_named(duckdb_v2_prepared_statement_handle statement,
                            const uint8_t *names, size_t length,
                            const duckdb_v2_value_handle *values, size_t count,
                            duckdb_v2_result_handle *out, duckdb_v2_error_info_handle *err) {
    duckdb_v2_identifier_t *views = count ? calloc(count, sizeof(*views)) : NULL;
    if (count && !views) return -1;
    int32_t code = -2;
    if (identifier_views(names, length, views, count))
        code = duckdb_v2_prepared_statement_execute(statement, views, values, count, out, err);
    free(views);
    return code;
}

int32_t bloodduck_bind_struct(duckdb_v2_factory_handle factory, const uint8_t *names, size_t length,
                              const duckdb_v2_value_handle *values, size_t count,
                              duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    duckdb_v2_identifier_t *views = count ? calloc(count, sizeof(*views)) : NULL;
    if (count && !views) return -1;
    int32_t code = -2;
    if (identifier_views(names, length, views, count))
        code = duckdb_v2_value_create_struct(factory, views, values, count, out, err);
    free(views);
    return code;
}

// Serialize the start of escaping streams with the entire managed transaction.
// DuckDB itself rejects BEGIN while an earlier stream is still active.
bool bloodduck_reserve(connection_owner *owner) {
    if (!owner) return false;
    bool expected = false;
    return atomic_compare_exchange_strong(&owner->reserved, &expected, true);
}

void bloodduck_unreserve(connection_owner *owner) {
    if (!owner) return;
    atomic_store(&owner->reserved, false);
}

bool bloodduck_poisoned(connection_owner *owner) {
    return owner ? atomic_load(&owner->poisoned) : true;
}

void bloodduck_poison(connection_owner *owner) {
    if (!owner) return;
    atomic_store(&owner->poisoned, true);
}

// The v2 constructors take a pointer to a C struct. Keep those layouts local
// to this translation unit, exposing only scalars to the Blood FFI.
int32_t bloodduck_bind_hugeint(duckdb_v2_factory_handle f, uint64_t lower, int64_t upper,
                              duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    duckdb_v2_hugeint_t value = {lower, upper};
    return duckdb_v2_value_create_hugeint(f, &value, out, err);
}

int32_t bloodduck_bind_uhugeint(duckdb_v2_factory_handle f, uint64_t lower, uint64_t upper,
                               duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    duckdb_v2_uhugeint_t value = {lower, upper};
    return duckdb_v2_value_create_uhugeint(f, &value, out, err);
}

int32_t bloodduck_bind_uuid(duckdb_v2_factory_handle f, uint64_t upper, uint64_t lower,
                           duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    // DuckDB flips the sign bit of the most significant word for UUID ordering.
    duckdb_v2_hugeint_t value = {lower, (int64_t)(upper ^ (UINT64_C(1) << 63))};
    return duckdb_v2_value_create_uuid(f, &value, out, err);
}

int32_t bloodduck_bind_decimal(duckdb_v2_factory_handle f, uint64_t lower, int64_t upper,
                              uint8_t precision, uint8_t scale, duckdb_v2_value_handle *out,
                              duckdb_v2_error_info_handle *err) {
    // 2.0.1 checks the storage tier. Enforce the declared number of digits too.
    if (!precision || precision > 38 || scale > precision) return -2;
    unsigned __int128 bits = ((unsigned __int128)(uint64_t)upper << 64) | lower;
    unsigned __int128 magnitude = upper < 0 ? 0 - bits : bits;
    unsigned __int128 bound = 1;
    for (uint8_t i = 0; i < precision; ++i) bound *= 10;
    if (magnitude >= bound) return -2;
    duckdb_v2_hugeint_t value = {lower, upper};
    return duckdb_v2_value_create_decimal(f, &value, precision, scale, out, err);
}

int32_t bloodduck_bind_interval(duckdb_v2_factory_handle f, int32_t months, int32_t days, int64_t micros,
                               duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    duckdb_v2_interval_t value = {months, days, micros};
    return duckdb_v2_value_create_interval(f, &value, out, err);
}

int32_t bloodduck_bind_time_tz(duckdb_v2_factory_handle f, int64_t micros, int32_t offset_seconds,
                              duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    if (micros < 0 || micros > INT64_C(86400000000) || offset_seconds < -57599 || offset_seconds > 57599) return -2;
    uint64_t bits = ((uint64_t)micros << 24) | (uint64_t)(57599 - offset_seconds);
    return duckdb_v2_value_create_time_tz(f, bits, out, err);
}

// Let the engine cast BIT and ENUM without exposing padding bits or indexes.
static int32_t scalar_cast(duckdb_v2_factory_handle factory, duckdb_v2_value_handle value,
                           DUCKDB_V2_LOGICAL_TYPE_ID target, duckdb_v2_value_handle *out,
                           duckdb_v2_error_info_handle *err) {
    duckdb_v2_logical_type_handle type = NULL;
    int32_t code = duckdb_v2_factory_create_type_from_id(factory, target, NULL, NULL, 0, &type, err);
    if (code) return code;
    code = duckdb_v2_value_cast(factory, value, type, out, err);
    duckdb_v2_logical_type_destroy(&type);
    return code;
}

int32_t bloodduck_cast_text(connection_owner *owner, duckdb_v2_value_handle value,
                           duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    if (!owner) return -2;
    duckdb_v2_factory_handle factory;
    int32_t code = duckdb_v2_connection_get_factory(owner->handle, &factory, err);
    if (code) return code;
    return scalar_cast(factory, value, DUCKDB_V2_LOGICAL_TYPE_ID_VARCHAR, out, err);
}

int32_t bloodduck_bind_bit(duckdb_v2_factory_handle factory, const uint8_t *text, size_t len,
                          duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    duckdb_v2_value_handle value = NULL;
    int32_t code = bloodduck_bind_bytes(factory, false, text, len, &value, err);
    if (code) return code;
    code = scalar_cast(factory, value, DUCKDB_V2_LOGICAL_TYPE_ID_BIT, out, err);
    duckdb_v2_value_destroy(&value);
    return code;
}

// The v2 API validates canonical sign/magnitude and owns the storage format.
int32_t bloodduck_bind_bignum(duckdb_v2_factory_handle factory, const uint8_t *magnitude, size_t len,
                             bool negative, duckdb_v2_value_handle *out, duckdb_v2_error_info_handle *err) {
    idx_t size = 0;
    int32_t code = duckdb_v2_bignum_encode(magnitude, len, negative, NULL, 0, &size, err);
    if (code) return code;
    uint8_t *buffer = malloc(size);
    if (!buffer) return -1;
    code = duckdb_v2_bignum_encode(magnitude, len, negative, buffer, size, &size, err);
    if (!code) {
        duckdb_v2_str bytes = {(const char *)buffer, size};
        code = duckdb_v2_value_create_bignum(factory, &bytes, out, err);
    }
    free(buffer);
    return code;
}

int32_t bloodduck_decode_bignum(duckdb_v2_value_handle cell, uint8_t *dest, size_t cap, idx_t *n,
                               bool *negative, duckdb_v2_error_info_handle *err) {
    if (cap && !dest) return -2;
    duckdb_v2_str bytes;
    int32_t code = duckdb_v2_value_get_blob(cell, &bytes, err);
    if (code) return code;
    return duckdb_v2_bignum_decode((const uint8_t *)bytes.ptr, bytes.len, cap ? dest : NULL, cap, n, negative, err);
}
