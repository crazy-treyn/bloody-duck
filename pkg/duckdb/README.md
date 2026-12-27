# duckdb

An experimental embedded client for Blood 0.0.24 using DuckDB 2.0.1’s v2 C API, including unstable functions. Add the package directly from `v0.1.0` with `--path pkg/duckdb --allow-ffi`, fetch the verified DuckDB v2.0.1 static libraries via [install-duckdb.sh](https://github.com/crazy-treyn/bloody-duck/blob/v0.1.0/scripts/install-duckdb.sh) (Linux/macOS) or [install-duckdb.ps1](https://github.com/crazy-treyn/bloody-duck/blob/v0.1.0/scripts/install-duckdb.ps1) (Windows), and pass `LIBRARY_PATH` (or `LIB` on Windows) to `blood test`, `blood run`, and `blood build --release`.

Provide `duckdb.Engine` and use `duckdb.open_memory()?` or `duckdb.open(path)?`. Close each linear handle with `defer`. For parallel queries let tasks borrow `db` and give each its own `db.connect()?`, or share a `duckdb.Pool`. Use prepared parameters for application data.

The [agent skill](skills/bloody-duck/SKILL.md) travels with the package. Find it under `skills/bloody-duck/SKILL.md` in the `cache_path` printed by `blood pkg info duckdb --json`.

The full source distribution includes the [native guide](https://github.com/crazy-treyn/bloody-duck/blob/master/docs/native-guide.md), [sales example](https://github.com/crazy-treyn/bloody-duck/blob/master/examples/sales/main.blood) and [build instructions](https://github.com/crazy-treyn/bloody-duck/blob/master/README.md). The optional adapters live in sibling packages.

[MIT license](LICENSE) · [DuckDB notice](src/duckdb/LICENSE) · [Third-party notices](DuckDB-THIRD-PARTY-NOTICES.txt)
