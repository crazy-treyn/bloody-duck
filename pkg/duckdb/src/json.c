#include "duckdb/duckdb_static_extension.h"
extern int32_t duckdb_extension_json_describe(duckdb_extension_descriptor *);
int32_t bloodduck_register_json(void) {
    return duckdb_register_static_extension(duckdb_extension_json_describe);
}
