# duckdb

An experimental embedded client for Blood 0.0.22 using DuckDB 2.0.1’s v2 C API, including unstable functions. The [platform packages](https://github.com/crazy-treyn/duckdb-blood#install-in-your-application) include the compiled DuckDB engine. Add the package with `blood pkg add` and `--allow-ffi`, then use ordinary `blood run`, `blood test` and `blood build --release` commands.

Provide `duckdb.Engine` and use `duckdb.open_memory()?` or `duckdb.open(path)?`. Close each linear handle with `defer`. For parallel queries let tasks borrow `db` and give each its own `db.connect()?`, or share a `duckdb.Pool`. Use prepared parameters for application data.

The [agent skill](skills/duckdb-blood/SKILL.md) travels with the package. Find it under `skills/duckdb-blood/SKILL.md` in the `cache_path` printed by `blood pkg info duckdb --json`.

The full source distribution includes the [native guide](https://github.com/crazy-treyn/duckdb-blood/blob/master/research/developer-experience.md), [sales example](https://github.com/crazy-treyn/duckdb-blood/blob/master/examples/sales/main.blood) and [build instructions](https://github.com/crazy-treyn/duckdb-blood/blob/master/README.md). The optional adapters live in sibling packages.

[MIT license](LICENSE) · [DuckDB notice](src/duckdb/LICENSE) · [Third-party notices](DuckDB-THIRD-PARTY-NOTICES.txt)
