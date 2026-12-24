# duckdb

The embedded native client for DuckDB 2.0.1 and Blood 0.0.22. The supported build target is Linux x86-64 with glibc. Grant `allow_ffi: true` for the package and use the matching release's `scripts/with-duckdb.sh` to link. The wrapper defaults to a single static executable.

Provide `duckdb.Engine` and use `duckdb.open_memory()?` or `duckdb.open(path)?`. Create a connection per concurrent worker with `db.connect()?` and close each linear handle with `defer`. Use prepared parameters for application data.

The full source distribution includes the [native guide](../../research/developer-experience.md), [sales example](../../examples/sales/main.blood) and [build instructions](../../README.md). The optional adapters live in sibling packages.

[MIT license](LICENSE) · [DuckDB notice](src/duckdb/LICENSE)
