// Helpers for the shared environment lifetime and length-delimited UTF-8 views.
// Distribution manifests set exactly one of these. A package lock pins its
// platform, so report a mismatch before the linker sees a foreign archive.
#if defined(BLOODDUCK_LINUX_X64) && (!defined(__linux__) || !defined(__x86_64__))
#error "This duckdb package targets Linux x64. Select the pkg branch for your build platform."
#elif defined(BLOODDUCK_MACOS_ARM64) && (!defined(__APPLE__) || !defined(__aarch64__))
#error "This duckdb package targets macOS arm64. Select the pkg branch for your build platform."
#elif defined(BLOODDUCK_WINDOWS_X64) && (!defined(_WIN32) || !defined(_M_X64))
#error "This duckdb package targets Windows x64. Select the pkg branch for your build platform."
#endif
#define DUCKDB_V2_API_ALLOW_UNSTABLE 1
#include "duckdb/duckdb_v2.h"
#include "duckdb/duckdb_static_extension.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#else
#include <pthread.h>
#endif

extern int32_t duckdb_extension_core_functions_describe(duckdb_extension_descriptor *);

_Static_assert(DUCKDB_V2_STATEMENT_TYPE_TRANSACTION == 9 && DUCKDB_V2_STATEMENT_TYPE_EXPLAIN == 14 &&
               DUCKDB_V2_STATEMENT_TYPE_PRAGMA == 17, "Update statement_kind");
_Static_assert(DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT == 14, "Update scalar_i64 type check");
_Static_assert(sizeof(void *) == 8 && sizeof(idx_t) == 8 && sizeof(DUCKDB_V2_ERROR) == 4,
               "Unsupported DuckDB ABI");

// DuckDB detects duplicate file opens within an environment. Independent
// environments allow conflicting writers even in a single process. All live
// handles therefore share this root, including sessions retained by cursors.
typedef struct {
    duckdb_v2_environment_handle env;
    size_t owners;
} environment;

static environment root;
#ifdef _WIN32
static SRWLOCK root_lock = SRWLOCK_INIT;
static void lock_root(void) { AcquireSRWLockExclusive(&root_lock); }
static void unlock_root(void) { ReleaseSRWLockExclusive(&root_lock); }
#else
static pthread_mutex_t root_lock = PTHREAD_MUTEX_INITIALIZER;
static void lock_root(void) { pthread_mutex_lock(&root_lock); }
static void unlock_root(void) { pthread_mutex_unlock(&root_lock); }
#endif

int32_t bloodduck_create(environment **out, duckdb_v2_error_info_handle *err) {
    int32_t code = 0;
    lock_root();
    if (!root.env) {
        duckdb_v2_str version = {0};
        code = duckdb_v2_library_version(&version, err);
        if (!code && (version.len != 6 || memcmp(version.ptr, "v2.0.1", 6))) code = -5;
        if (!code && duckdb_register_static_extension(duckdb_extension_core_functions_describe)) code = -3;
        if (!code) code = duckdb_v2_environment_create(&root.env, err);
    }
    if (!code) {
        root.owners++;
        *out = &root;
    }
    unlock_root();
    return code;
}

void bloodduck_retain(environment *owner) {
    lock_root();
    owner->owners++;
    unlock_root();
}

void bloodduck_release(environment *owner) {
    lock_root();
    if (--owner->owners == 0) duckdb_v2_environment_destroy(&owner->env);
    unlock_root();
}

static duckdb_v2_str option_bool(bool flag) {
    return flag ? (duckdb_v2_str){"true", 4} : (duckdb_v2_str){"false", 5};
}

int32_t bloodduck_instance(environment *owner, uint64_t threads, const char *memory,
                           bool external_access, bool autoinstall_extensions,
                           duckdb_v2_instance_handle *out, duckdb_v2_error_info_handle *err) {
    duckdb_v2_str keys[4], values[4];
    idx_t n = 0;
    char buf[24];
    if (threads) {
        snprintf(buf, sizeof(buf), "%llu", (unsigned long long)threads);
        keys[n] = (duckdb_v2_str){"threads", 7};
        values[n++] = (duckdb_v2_str){buf, strlen(buf)};
    }
    if (*memory) {
        keys[n] = (duckdb_v2_str){"memory_limit", 12};
        values[n++] = (duckdb_v2_str){memory, strlen(memory)};
    }
    keys[n] = (duckdb_v2_str){"enable_external_access", sizeof("enable_external_access") - 1};
    values[n++] = option_bool(external_access);
    keys[n] = (duckdb_v2_str){"autoinstall_known_extensions", sizeof("autoinstall_known_extensions") - 1};
    values[n++] = option_bool(autoinstall_extensions);
    return duckdb_v2_instance_create_with_options(owner->env, keys, values, n, out, err);
}

int32_t bloodduck_attach(duckdb_v2_instance_handle db, const char *path, bool read_only,
                         duckdb_v2_error_info_handle *err) {
    duckdb_v2_str name = {path, strlen(path)};
    duckdb_v2_attach_options_handle opts = NULL;
    int32_t code = 0;
    if (read_only) {
        duckdb_v2_str key = {"read_only", 9}, value = {"true", 4};
        code = duckdb_v2_attach_options_create(db, &opts, err);
        if (!code) code = duckdb_v2_attach_options_set(opts, &key, &value, err);
    }
    if (!code) code = duckdb_v2_instance_attach(db, NULL, &name, opts, true, err);
    if (opts) duckdb_v2_attach_options_destroy(&opts);
    return code;
}

size_t bloodduck_message(duckdb_v2_error_info_handle info, uint8_t *dest, size_t capacity) {
    duckdb_v2_str text = {0};
    if (!info || duckdb_v2_error_info_get_text(info, &text)) return 0;
    if (text.len && text.len <= capacity) memcpy(dest, text.ptr, text.len);
    return text.len;
}

// Neither name nor type outlives its borrowed schema. Copy to Blood while
// the schema is alive. As with logical_type_to_text, n excludes the NUL.
int32_t bloodduck_schema_text(duckdb_v2_schema_handle schema, idx_t col, bool type_text,
                              uint8_t *dest, size_t cap, idx_t *n, duckdb_v2_error_info_handle *err) {
    duckdb_v2_identifier_t name;
    duckdb_v2_logical_type_handle type;
    int32_t code = duckdb_v2_schema_get_field(schema, col, &name, &type, err);
    if (code) return code;
    if (type_text) return duckdb_v2_logical_type_to_text(type, cap ? (char *)dest : NULL, cap, n, err);
    *n = name.len;
    if (cap && name.len < cap) {
        if (name.len) memcpy(dest, name.ptr, name.len);
        dest[name.len] = 0;
    }
    return 0;
}
