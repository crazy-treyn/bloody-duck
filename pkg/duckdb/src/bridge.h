// Shared by bridge.c and params.c.
#ifndef BLOODDUCK_BRIDGE_H
#define BLOODDUCK_BRIDGE_H
#define DUCKDB_V2_API_ALLOW_UNSTABLE 1
#include "duckdb/duckdb_v2.h"

#include <stddef.h>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
typedef SRWLOCK mutex;
#define MUTEX_INIT SRWLOCK_INIT
static inline int mutex_init(mutex *m) { InitializeSRWLock(m); return 0; }
static inline void mutex_destroy(mutex *m) { (void)m; }
static inline void lock(mutex *m) { AcquireSRWLockExclusive(m); }
static inline void unlock(mutex *m) { ReleaseSRWLockExclusive(m); }
#else
#include <pthread.h>
typedef pthread_mutex_t mutex;
#define MUTEX_INIT PTHREAD_MUTEX_INITIALIZER
static inline int mutex_init(mutex *m) { return pthread_mutex_init(m, NULL); }
static inline void mutex_destroy(mutex *m) { pthread_mutex_destroy(m); }
static inline void lock(mutex *m) { pthread_mutex_lock(m); }
static inline void unlock(mutex *m) { pthread_mutex_unlock(m); }
#endif

// DuckDB detects duplicate file opens within an environment. Independent
// environments allow conflicting writers even in a single process. All live
// handles therefore share this root, including sessions retained by cursors.
typedef struct {
    duckdb_v2_environment_handle env;
    size_t owners;
} environment;

void bloodduck_retain(environment *owner);
void bloodduck_release(environment *owner);
#endif
