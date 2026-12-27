// Helpers for the shared environment lifetime, startup options, pre-main CPU
// checks, and thin C shims isolating Blood from unstable duckdb_v2_* signatures.
#include "bridge.h"
#include "duckdb/duckdb_static_extension.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if defined(__linux__) && defined(__x86_64__)
#include <unistd.h>
// Official DuckDB v2.0.1 x86-64 static archives compile with -march=x86-64-v3
// and execute AVX2/BMI instructions inside C++ .init_array static constructors
// before main(). Check x86-64-v3 support in .preinit_array for executables
// (and high-priority constructor for -fPIC DSOs, where GNU ld forbids
// .preinit_array), using compiler builtins rather than GNU inline asm so strict
// FFI builds succeed and non-AVX2 hosts fail cleanly instead of SIGILL.
#if defined(__PIC__) && !defined(__PIE__)
__attribute__((constructor(101), target("no-avx,no-avx2,no-fma,no-bmi,no-bmi2,no-f16c,no-lzcnt,no-movbe")))
#else
__attribute__((target("no-avx,no-avx2,no-fma,no-bmi,no-bmi2,no-f16c,no-lzcnt,no-movbe")))
#endif
static void bloodduck_check_x86_64_v3(void) {
    __builtin_cpu_init();
#if (defined(__clang__) && __clang_major__ >= 18) || (!defined(__clang__) && defined(__GNUC__) && __GNUC__ >= 11)
    if (__builtin_cpu_supports("x86-64-v3")) return;
#else
    if (__builtin_cpu_supports("sse3") && __builtin_cpu_supports("ssse3") &&
        __builtin_cpu_supports("sse4.1") && __builtin_cpu_supports("sse4.2") &&
        __builtin_cpu_supports("popcnt") && __builtin_cpu_supports("avx") &&
        __builtin_cpu_supports("avx2") && __builtin_cpu_supports("bmi") &&
        __builtin_cpu_supports("bmi2") && __builtin_cpu_supports("fma")) return;
#endif
    static const char msg[] =
        "Bloody Duck requires an x86-64-v3 CPU (AVX2, BMI1, BMI2, FMA, F16C, LZCNT, MOVBE, OSXSAVE).\n";
    ssize_t unused = write(2, msg, sizeof(msg) - 1);
    (void)unused;
    _exit(1);
}
#if !(defined(__PIC__) && !defined(__PIE__))
__attribute__((section(".preinit_array"), used))
static void (*const bloodduck_preinit_v3)(void) = bloodduck_check_x86_64_v3;
#endif
#elif defined(_WIN32) && (defined(_M_X64) || defined(__x86_64__))
#if defined(__clang__)
// Avoid <intrin.h> because Blood compiles external FFI C sources with
// -fno-gnu-inline-asm, which rejects unrelated GNU asm helpers in that header.
void __cpuid(int[4], int);
void __cpuidex(int[4], int, int);
__attribute__((target("xsave,no-avx,no-avx2,no-fma,no-bmi,no-bmi2,no-f16c,no-lzcnt,no-movbe"), noinline))
static unsigned long long bloodduck_read_xcr0(void) {
    return __builtin_ia32_xgetbv(0);
}
__attribute__((target("no-avx,no-avx2,no-fma,no-bmi,no-bmi2,no-f16c,no-lzcnt,no-movbe")))
#else
#include <intrin.h>
static unsigned long long bloodduck_read_xcr0(void) {
    return _xgetbv(0);
}
#endif
static int __cdecl bloodduck_check_x86_64_v3(void) {
    int regs[4] = {0};
    __cpuid(regs, 0);
    if (regs[0] < 7) goto unsupported;
    __cpuid(regs, 1);
    // SSE3(0), SSSE3(9), FMA(12), CMPXCHG16B(13), SSE4.1(19), SSE4.2(20),
    // MOVBE(22), POPCNT(23), OSXSAVE(27), AVX(28), F16C(29)
    uint32_t need1 = (1u << 0) | (1u << 9) | (1u << 12) | (1u << 13) | (1u << 19) |
                     (1u << 20) | (1u << 22) | (1u << 23) | (1u << 27) | (1u << 28) | (1u << 29);
    if (((uint32_t)regs[2] & need1) != need1) goto unsupported;
    if ((bloodduck_read_xcr0() & 0x6ull) != 0x6ull) goto unsupported;
    __cpuidex(regs, 7, 0);
    uint32_t need7 = (1u << 3) | (1u << 5) | (1u << 8);
    if (((uint32_t)regs[1] & need7) != need7) goto unsupported;
    __cpuid(regs, (int)0x80000001u);
    // LAHF_LM(0), LZCNT/ABM(5)
    uint32_t need_ext = (1u << 0) | (1u << 5);
    if (((uint32_t)regs[2] & need_ext) != need_ext) goto unsupported;
    return 0;
unsupported:
    {
        static const char msg[] =
            "Bloody Duck requires an x86-64-v3 CPU (AVX2, BMI1, BMI2, FMA, F16C, LZCNT, MOVBE, OSXSAVE).\n";
        DWORD written = 0;
        HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
        if (err && err != INVALID_HANDLE_VALUE) WriteFile(err, msg, (DWORD)(sizeof(msg) - 1), &written, NULL);
        ExitProcess(1);
    }
}
#pragma section(".CRT$XIU", read)
#if defined(__clang__)
__attribute__((used))
#endif
__declspec(allocate(".CRT$XIU"))
int (__cdecl *const bloodduck_preinit_v3)(void) = bloodduck_check_x86_64_v3;
#pragma comment(linker, "/include:bloodduck_preinit_v3")
#endif

extern int32_t duckdb_extension_core_functions_describe(duckdb_extension_descriptor *);
extern int32_t duckdb_extension_json_describe(duckdb_extension_descriptor *);
extern int32_t duckdb_extension_parquet_describe(duckdb_extension_descriptor *);
#if defined(__linux__) || defined(__APPLE__)
extern int32_t duckdb_extension_loadable_extensions_describe(duckdb_extension_descriptor *);
extern int32_t duckdb_extension_httplib_describe(duckdb_extension_descriptor *);
#endif

#if defined(__linux__)
#include <elf.h>
#include <sys/auxv.h>
// Fully static glibc binaries (-static and -static-pie) have no PT_INTERP
// runtime linker; calling dlopen() in them crashes on TLS/NSS collision.
// (Note: -static-pie still defines _DYNAMIC for self-relocation, so check
// PT_INTERP in the process's ELF program headers rather than _DYNAMIC.)
static bool bloodduck_can_load_extensions(void) {
    unsigned long phdr = getauxval(AT_PHDR);
    unsigned long phent = getauxval(AT_PHENT);
    unsigned long phnum = getauxval(AT_PHNUM);
    if (!phdr || phent < sizeof(Elf64_Phdr)) return false;
    for (unsigned long i = 0; i < phnum; ++i) {
        const Elf64_Phdr *p = (const Elf64_Phdr *)(uintptr_t)(phdr + i * phent);
        if (p->p_type == PT_INTERP) return true;
    }
    return false;
}
#elif defined(__APPLE__)
static bool bloodduck_can_load_extensions(void) { return true; }
#else
static bool bloodduck_can_load_extensions(void) { return false; }
#endif

_Static_assert(DUCKDB_V2_STATEMENT_TYPE_SELECT == 1 && DUCKDB_V2_STATEMENT_TYPE_INSERT == 2 &&
               DUCKDB_V2_STATEMENT_TYPE_UPDATE == 3 && DUCKDB_V2_STATEMENT_TYPE_CREATE == 4 &&
               DUCKDB_V2_STATEMENT_TYPE_DELETE == 5 && DUCKDB_V2_STATEMENT_TYPE_PREPARE == 6 &&
               DUCKDB_V2_STATEMENT_TYPE_EXECUTE == 7 && DUCKDB_V2_STATEMENT_TYPE_ALTER == 8 &&
               DUCKDB_V2_STATEMENT_TYPE_TRANSACTION == 9 && DUCKDB_V2_STATEMENT_TYPE_COPY == 10 &&
               DUCKDB_V2_STATEMENT_TYPE_EXPLAIN == 14 && DUCKDB_V2_STATEMENT_TYPE_DROP == 15 &&
               DUCKDB_V2_STATEMENT_TYPE_PRAGMA == 17 && DUCKDB_V2_STATEMENT_TYPE_CALL == 19 &&
               DUCKDB_V2_STATEMENT_TYPE_SET == 20 && DUCKDB_V2_STATEMENT_TYPE_LOAD == 21 &&
               DUCKDB_V2_STATEMENT_TYPE_ATTACH == 25 && DUCKDB_V2_STATEMENT_TYPE_DETACH == 26 &&
               DUCKDB_V2_STATEMENT_TYPE_MULTI == 27 && DUCKDB_V2_STATEMENT_TYPE_MERGE_INTO == 30,
               "Update statement_kind");
_Static_assert(DUCKDB_V2_LOGICAL_TYPE_ID_BIGINT == 14, "Update scalar_i64 type check");
_Static_assert(sizeof(void *) == 8 && sizeof(idx_t) == 8 && sizeof(DUCKDB_V2_ERROR) == 4,
               "Unsupported DuckDB ABI");

static environment root;
static mutex root_lock = MUTEX_INIT;

bool bloodduck_loadable_extensions_enabled(void) {
    return bloodduck_can_load_extensions();
}

int32_t bloodduck_create(environment **out, duckdb_v2_error_info_handle *err) {
    if (!out) return -2;
    int32_t code = 0;
    lock(&root_lock);
    if (!root.env) {
        duckdb_v2_str version = {0};
        code = duckdb_v2_library_version(&version, err);
        if (!code && (version.len != 6 || memcmp(version.ptr, "v2.0.1", 6))) code = -5;
        if (!code && duckdb_register_static_extension(duckdb_extension_core_functions_describe)) code = -3;
        if (!code && duckdb_register_static_extension(duckdb_extension_json_describe)) code = -9;
        if (!code && duckdb_register_static_extension(duckdb_extension_parquet_describe)) code = -10;
#if defined(__linux__) || defined(__APPLE__)
        if (!code && bloodduck_can_load_extensions()) {
            if (duckdb_register_static_extension(duckdb_extension_loadable_extensions_describe)) code = -11;
            if (!code && duckdb_register_static_extension(duckdb_extension_httplib_describe)) code = -12;
        }
#endif
        if (!code) code = duckdb_v2_environment_create(&root.env, err);
    }
    if (!code) {
        root.owners++;
        *out = &root;
    }
    unlock(&root_lock);
    return code;
}

void bloodduck_retain(environment *owner) {
    if (!owner) return;
    lock(&root_lock);
    owner->owners++;
    unlock(&root_lock);
}

static void try_destroy_env_locked(environment *owner) {
    if (!owner || owner->owners || !owner->env) return;
    // DuckDB returns ERROR_RESOURCE_IN_USE and preserves owner->env if an
    // instance handle is still alive; keep owner->env intact until it closes.
    DUCKDB_V2_ERROR rc = duckdb_v2_environment_destroy(&owner->env);
    (void)rc;
}

void bloodduck_release(environment *owner) {
    if (!owner) return;
    lock(&root_lock);
    if (owner->owners && --owner->owners == 0) try_destroy_env_locked(owner);
    unlock(&root_lock);
}

static duckdb_v2_str option_bool(bool flag) {
    return flag ? (duckdb_v2_str){"true", 4} : (duckdb_v2_str){"false", 5};
}

int32_t bloodduck_instance_with_config(
    environment *owner, uint64_t threads, uint64_t external_threads, uint64_t async_threads,
    const char *memory, bool external_access, bool autoinstall_extensions, bool autoload_extensions,
    bool allow_community_extensions, bool allow_unsigned_extensions, bool allow_persistent_secrets,
    const char *extension_directory, const char *temp_directory, const char *max_temp_directory_size,
    uint64_t max_execution_time_ms, duckdb_v2_instance_handle *out, duckdb_v2_error_info_handle *err) {
    if (!owner || !owner->env || !out) return -2;
    duckdb_v2_str keys[16], values[16];
    idx_t n = 0;
    char tbuf[24], ebuf[24], abuf[24], mbuf[24];
    if (threads) {
        snprintf(tbuf, sizeof(tbuf), "%llu", (unsigned long long)threads);
        keys[n] = (duckdb_v2_str){"threads", 7};
        values[n++] = (duckdb_v2_str){tbuf, strlen(tbuf)};
    }
    if (external_threads) {
        snprintf(ebuf, sizeof(ebuf), "%llu", (unsigned long long)external_threads);
        keys[n] = (duckdb_v2_str){"external_threads", 16};
        values[n++] = (duckdb_v2_str){ebuf, strlen(ebuf)};
    }
    // DuckDB 2.0 defaults async_threads to min(4 * cores, 256) per instance even
    // when threads = 1. Bound the default unless the caller asks for a specific count.
    uint64_t effective_async = async_threads ? async_threads : (threads && threads < 4 ? threads : 4);
    snprintf(abuf, sizeof(abuf), "%llu", (unsigned long long)effective_async);
    keys[n] = (duckdb_v2_str){"async_threads", 13};
    values[n++] = (duckdb_v2_str){abuf, strlen(abuf)};
    if (memory && *memory) {
        keys[n] = (duckdb_v2_str){"memory_limit", 12};
        values[n++] = (duckdb_v2_str){memory, strlen(memory)};
    }
    keys[n] = (duckdb_v2_str){"autoinstall_known_extensions", sizeof("autoinstall_known_extensions") - 1};
    values[n++] = option_bool(autoinstall_extensions);
    keys[n] = (duckdb_v2_str){"autoload_known_extensions", sizeof("autoload_known_extensions") - 1};
    values[n++] = option_bool(autoload_extensions);
    keys[n] = (duckdb_v2_str){"allow_community_extensions", sizeof("allow_community_extensions") - 1};
    values[n++] = option_bool(allow_community_extensions);
    keys[n] = (duckdb_v2_str){"allow_unsigned_extensions", sizeof("allow_unsigned_extensions") - 1};
    values[n++] = option_bool(allow_unsigned_extensions);
    keys[n] = (duckdb_v2_str){"allow_persistent_secrets", sizeof("allow_persistent_secrets") - 1};
    values[n++] = option_bool(allow_persistent_secrets);
    if (extension_directory && *extension_directory) {
        keys[n] = (duckdb_v2_str){"extension_directory", sizeof("extension_directory") - 1};
        values[n++] = (duckdb_v2_str){extension_directory, strlen(extension_directory)};
    }
    if (temp_directory && *temp_directory) {
        keys[n] = (duckdb_v2_str){"temp_directory", sizeof("temp_directory") - 1};
        values[n++] = (duckdb_v2_str){temp_directory, strlen(temp_directory)};
    }
    if (max_temp_directory_size && *max_temp_directory_size) {
        keys[n] = (duckdb_v2_str){"max_temp_directory_size", sizeof("max_temp_directory_size") - 1};
        values[n++] = (duckdb_v2_str){max_temp_directory_size, strlen(max_temp_directory_size)};
    }
    if (max_execution_time_ms) {
        snprintf(mbuf, sizeof(mbuf), "%llu", (unsigned long long)max_execution_time_ms);
        keys[n] = (duckdb_v2_str){"max_execution_time", sizeof("max_execution_time") - 1};
        values[n++] = (duckdb_v2_str){mbuf, strlen(mbuf)};
    }
    // Emit enable_external_access last: DuckDB applies startup options in order
    // and rejects temp_directory/extension_directory after external access is disabled.
    keys[n] = (duckdb_v2_str){"enable_external_access", sizeof("enable_external_access") - 1};
    values[n++] = option_bool(external_access);
    return duckdb_v2_instance_create_with_options(owner->env, keys, values, n, out, err);
}

int32_t bloodduck_instance(environment *owner, uint64_t threads, const char *memory,
                           bool external_access, bool autoinstall_extensions,
                           duckdb_v2_instance_handle *out, duckdb_v2_error_info_handle *err) {
    return bloodduck_instance_with_config(owner, threads, 0, 0, memory, external_access,
                                          autoinstall_extensions, false, false, false, false,
                                          "", "", "", 0, out, err);
}

int32_t bloodduck_config_set(duckdb_v2_instance_handle db, const char *name, const char *value,
                             duckdb_v2_error_info_handle *err) {
    if (!db || !name || !*name || !value) return -2;
    duckdb_v2_config_handle cfg = NULL;
    int32_t code = duckdb_v2_instance_get_config(db, &cfg, err);
    if (code) return code;
    duckdb_v2_identifier_t key = {name, strlen(name)};
    duckdb_v2_str val = {value, strlen(value)};
    return duckdb_v2_config_set_option_text(cfg, &key, &val, DUCKDB_V2_SETTING_SCOPE_GLOBAL, err);
}

// Set a LIST(VARCHAR) global option via typed DuckDB values instead of SQL text
// parsing, preserving quotes, backslashes, and trailing slashes verbatim.
int32_t bloodduck_config_set_str_list(duckdb_v2_instance_handle db, const char *name,
                                      const uint8_t *packed, size_t len,
                                      duckdb_v2_error_info_handle *err) {
    if (!db || !name || !*name || (len && !packed)) return -2;
    idx_t count = 0;
    size_t pos = 0;
    while (pos < len) {
        const uint8_t *nul = memchr(packed + pos, 0, len - pos);
        if (!nul || nul == packed + pos) return -2;
        count++;
        pos = (size_t)(nul - packed) + 1;
    }
    duckdb_v2_config_handle cfg = NULL;
    duckdb_v2_factory_handle factory = NULL;
    duckdb_v2_logical_type_handle vtype = NULL;
    duckdb_v2_value_handle list = NULL;
    duckdb_v2_value_handle *items = count ? calloc((size_t)count, sizeof(*items)) : NULL;
    if (count && !items) return -1;
    int32_t code = duckdb_v2_instance_get_config(db, &cfg, err);
    if (!code) code = duckdb_v2_instance_get_factory(db, &factory, err);
    if (!code) code = duckdb_v2_factory_create_type_from_id(
        factory, DUCKDB_V2_LOGICAL_TYPE_ID_VARCHAR, NULL, NULL, 0, &vtype, err);
    pos = 0;
    for (idx_t i = 0; !code && i < count; ++i) {
        const char *s = (const char *)(packed + pos);
        size_t slen = strlen(s);
        duckdb_v2_str sv = {s, slen};
        code = duckdb_v2_value_create_varchar(factory, &sv, &items[i], err);
        pos += slen + 1;
    }
    if (!code) code = duckdb_v2_value_create_list(factory, vtype, items, count, &list, err);
    if (!code) {
        duckdb_v2_identifier_t key = {name, strlen(name)};
        code = duckdb_v2_config_set_option_value(cfg, &key, list, DUCKDB_V2_SETTING_SCOPE_GLOBAL, err);
    }
    if (list) duckdb_v2_value_destroy(&list);
    if (items) {
        for (idx_t i = 0; i < count; ++i)
            if (items[i]) duckdb_v2_value_destroy(&items[i]);
        free(items);
    }
    if (vtype) duckdb_v2_logical_type_destroy(&vtype);
    return code;
}

int32_t bloodduck_attach(duckdb_v2_instance_handle db, const char *path, bool read_only,
                         duckdb_v2_error_info_handle *err) {
    if (!db || !path) return -2;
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
    if (text.len && text.len <= capacity && dest) memcpy(dest, text.ptr, text.len);
    return text.len;
}

int32_t bloodduck_free_error(duckdb_v2_error_info_handle *err) {
    return err ? (int32_t)duckdb_v2_error_info_destroy(err) : 0;
}

int32_t bloodduck_free_instance(duckdb_v2_instance_handle *db) {
    int32_t code = db ? (int32_t)duckdb_v2_instance_destroy(db) : 0;
    lock(&root_lock);
    if (!root.owners && root.env) try_destroy_env_locked(&root);
    unlock(&root_lock);
    return code;
}

int32_t bloodduck_connect(duckdb_v2_instance_handle db, duckdb_v2_connection_handle *conn,
                          duckdb_v2_error_info_handle *err) {
    return duckdb_v2_connection_create(db, conn, err);
}

int32_t bloodduck_parse(duckdb_v2_connection_handle conn, const char *sql, bool invalidate,
                        duckdb_v2_statement_iterator_handle *it, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_parse_sql(conn, sql, invalidate, it, err);
}

int32_t bloodduck_next(duckdb_v2_statement_iterator_handle it, duckdb_v2_sql_statement_handle *stmt,
                       duckdb_v2_error_info_handle *err) {
    return duckdb_v2_statement_iterator_next(it, stmt, err);
}

int32_t bloodduck_free_iterator(duckdb_v2_statement_iterator_handle *it) {
    return it ? (int32_t)duckdb_v2_statement_iterator_destroy(it) : 0;
}

int32_t bloodduck_free_statement(duckdb_v2_sql_statement_handle *stmt) {
    return stmt ? (int32_t)duckdb_v2_sql_statement_destroy(stmt) : 0;
}

int32_t bloodduck_statement_kind(duckdb_v2_sql_statement_handle stmt, DUCKDB_V2_STATEMENT_TYPE *kind,
                                 duckdb_v2_error_info_handle *err) {
    return duckdb_v2_sql_statement_get_type(stmt, kind, err);
}

int32_t bloodduck_param_count(duckdb_v2_sql_statement_handle stmt, idx_t *count,
                              duckdb_v2_error_info_handle *err) {
    return duckdb_v2_sql_statement_get_parameter_count(stmt, count, err);
}

int32_t bloodduck_execute(duckdb_v2_connection_handle conn, duckdb_v2_sql_statement_handle stmt,
                          duckdb_v2_result_handle *result, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_statement_execute(conn, stmt, NULL, NULL, 0, result, err);
}

int32_t bloodduck_drain(duckdb_v2_result_handle result, idx_t *changed, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_result_drain(result, changed, err);
}

int32_t bloodduck_fetch(duckdb_v2_result_handle result, duckdb_v2_data_chunk_handle *chunk,
                        duckdb_v2_error_info_handle *err) {
    return duckdb_v2_result_fetch_chunk(result, chunk, err);
}

int32_t bloodduck_chunk_size(duckdb_v2_data_chunk_handle chunk, idx_t *n, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_data_chunk_get_size(chunk, n, err);
}

int32_t bloodduck_chunk_width(duckdb_v2_data_chunk_handle chunk, idx_t *n, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_data_chunk_get_vector_count(chunk, n, err);
}

int32_t bloodduck_chunk_vector(duckdb_v2_data_chunk_handle chunk, idx_t idx, duckdb_v2_vector_handle *v,
                               duckdb_v2_error_info_handle *err) {
    return duckdb_v2_data_chunk_get_vector(chunk, idx, v, err);
}

int32_t bloodduck_free_chunk(duckdb_v2_data_chunk_handle *chunk) {
    return chunk ? (int32_t)duckdb_v2_data_chunk_destroy(chunk) : 0;
}

int32_t bloodduck_free_result(duckdb_v2_result_handle *result) {
    return result ? (int32_t)duckdb_v2_result_destroy(result) : 0;
}

int32_t bloodduck_describe(duckdb_v2_connection_handle conn, duckdb_v2_sql_statement_handle stmt,
                           duckdb_v2_schema_handle *output, duckdb_v2_schema_handle *params,
                           duckdb_v2_error_info_handle *err) {
    return duckdb_v2_statement_bind(conn, stmt, output, params, err);
}

int32_t bloodduck_schema_count(duckdb_v2_schema_handle schema, idx_t *count, duckdb_v2_error_info_handle *err) {
    return duckdb_v2_schema_get_count(schema, count, err);
}

int32_t bloodduck_free_schema(duckdb_v2_schema_handle *schema) {
    return schema ? (int32_t)duckdb_v2_schema_destroy(schema) : 0;
}

int32_t bloodduck_progress(duckdb_v2_connection_handle conn, double *pct, uint64_t *done, uint64_t *total,
                           duckdb_v2_error_info_handle *err) {
    return duckdb_v2_connection_progress_get(conn, pct, done, total, err);
}

// Neither name nor type outlives its borrowed schema. Copy to Blood while
// the schema is alive. As with logical_type_to_text, n excludes the NUL.
int32_t bloodduck_schema_text(duckdb_v2_schema_handle schema, idx_t col, bool type_text,
                              uint8_t *dest, size_t cap, idx_t *n, duckdb_v2_error_info_handle *err) {
    if (!schema || !n || (cap && !dest)) return -2;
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
