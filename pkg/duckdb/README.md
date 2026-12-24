# duckdb

An experimental embedded client for Blood 0.0.22 using DuckDB 2.0.1’s v2 C API, including unstable functions. The [launcher](../../duckdb-blood.py) adds the dependency with `allow_ffi: true`. The package includes its [build tools](tools) for Linux x86-64 with glibc, Apple Silicon macOS and Windows x64. The default links DuckDB into the application.

Provide `duckdb.Engine` and use `duckdb.open_memory()?` or `duckdb.open(path)?`. Create a connection per concurrent worker with `db.connect()?` and close each linear handle with `defer`. Use prepared parameters for application data.

The [agent skill](skills/duckdb-blood/SKILL.md) travels with the package. Run `python3 duckdb-blood.py skill --path` to point an agent to your locked version.

The full source distribution includes the [native guide](../../research/developer-experience.md), [sales example](../../examples/sales/main.blood) and [build instructions](../../README.md). The optional adapters live in sibling packages.

[MIT license](LICENSE) · [DuckDB notice](src/duckdb/LICENSE)
