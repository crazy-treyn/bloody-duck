#define DUCKDB_V2_API_ALLOW_UNSTABLE 1
#include "duckdb_v2.h"
#include <stdio.h>
#define CHECK(call)                                                            \
  do {                                                                         \
    int code = (call);                                                         \
    if (code) {                                                                \
      fprintf(stderr, "%s failed: %d\n", #call, code);                         \
      return 1;                                                                \
    }                                                                          \
  } while (0)
int main(void) {
  duckdb_v2_str version, path = {":memory:", 8};
  CHECK(duckdb_v2_library_version(&version, NULL));
  printf("%.*s\n", (int)version.len, version.ptr);
  duckdb_v2_environment_handle env;
  duckdb_v2_instance_handle db;
  duckdb_v2_connection_handle conn;
  duckdb_v2_statement_iterator_handle it;
  duckdb_v2_sql_statement_handle stmt;
  CHECK(duckdb_v2_environment_create(&env, NULL));
  CHECK(duckdb_v2_instance_create(env, &db, NULL));
  CHECK(duckdb_v2_instance_attach(db, NULL, &path, NULL, true, NULL));
  CHECK(duckdb_v2_connection_create(db, &conn, NULL));
  CHECK(duckdb_v2_parse_sql(conn, "select i from range(1000000) t(i)", true,
                            &it, NULL));
  CHECK(duckdb_v2_statement_iterator_next(it, &stmt, NULL));
  duckdb_v2_result_handle result;
  CHECK(duckdb_v2_statement_execute(conn, stmt, NULL, NULL, 0, &result, NULL));
  long long rows = 0, sum = 0, batches = 0;
  for (;;) {
    duckdb_v2_data_chunk_handle chunk;
    CHECK(duckdb_v2_result_fetch_chunk(result, &chunk, NULL));
    if (!chunk)
      break;
    duckdb_v2_vector_handle vector;
    duckdb_v2_vector_view view;
    CHECK(duckdb_v2_data_chunk_get_vector(chunk, 0, &vector, NULL));
    CHECK(duckdb_v2_vector_get_view(vector, &view, NULL));
    for (idx_t i = 0; i < view.count; i++)
      sum += ((const int64_t *)view.data)[view.sel ? view.sel[i] : i];
    rows += view.count;
    batches++;
    CHECK(duckdb_v2_data_chunk_destroy(&chunk));
  }
  CHECK(duckdb_v2_result_destroy(&result));
  printf("native %lld %lld %lld\n", rows, batches, sum);
  if (rows != 1000000 || sum != 499999500000LL)
    return 2;
  duckdb_v2_arrow_result_handle ar;
  CHECK(duckdb_v2_statement_execute_arrow(conn, stmt, NULL, NULL, 0, 0, &ar,
                                          NULL));
  rows = sum = batches = 0;
  for (;;) {
    struct ArrowArray a = {0};
    CHECK(duckdb_v2_arrow_result_fetch_array(ar, &a, NULL));
    if (!a.release)
      break;
    struct ArrowArray *v = a.children[0];
    for (int64_t i = 0; i < a.length; i++)
      sum += ((const int64_t *)v->buffers[1])[v->offset + a.offset + i];
    rows += a.length;
    batches++;
    a.release(&a);
  }
  printf("arrow %lld %lld %lld\n", rows, batches, sum);
  CHECK(duckdb_v2_arrow_result_destroy(&ar));
  CHECK(duckdb_v2_sql_statement_destroy(&stmt));
  CHECK(duckdb_v2_statement_iterator_destroy(&it));
  CHECK(duckdb_v2_connection_destroy(&conn));
  CHECK(duckdb_v2_instance_destroy(&db));
  CHECK(duckdb_v2_environment_destroy(&env));
  return rows != 1000000 || sum != 499999500000LL;
}
