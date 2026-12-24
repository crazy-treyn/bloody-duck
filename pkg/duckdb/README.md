# duckdb

The embedded native client for DuckDB 2.0.1 and Blood 0.0.22. Grant `allow_ffi: true` and keep the matching release's build scripts together. Use `scripts/with-duckdb.sh` on Linux x86-64 with glibc and Apple Silicon macOS, or `python scripts/with-duckdb.py` on Windows x64. The default links DuckDB into the application.

Provide `duckdb.Engine` and use `duckdb.open_memory()?` or `duckdb.open(path)?`. Create a connection per concurrent worker with `db.connect()?` and close each linear handle with `defer`. Use prepared parameters for application data.

The full source distribution includes the [native guide](../../research/developer-experience.md), [sales example](../../examples/sales/main.blood) and [build instructions](../../README.md). The optional adapters live in sibling packages.

[MIT license](LICENSE) · [DuckDB notice](src/duckdb/LICENSE)
