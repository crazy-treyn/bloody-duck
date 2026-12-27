# duckdb

An experimental embedded client for Blood 0.0.24 using DuckDB 2.0.1’s v2 C API, including unstable functions. The [platform packages](https://github.com/crazy-treyn/bloody-duck#install-in-your-application) include the compiled DuckDB engine. Add the package with `blood pkg add` and `--allow-ffi`, then use ordinary `blood run`, `blood test` and `blood build --release` commands.

Provide `duckdb.Engine` and use `duckdb.open_memory()?` or `duckdb.open(path)?`. Close each linear handle with `defer`. For parallel queries let tasks borrow `db` and give each its own `db.connect()?`, or share a `duckdb.Pool`. Use prepared parameters for application data.

The [agent skill](skills/bloody-duck/SKILL.md) travels with the package. Find it under `skills/bloody-duck/SKILL.md` in the `cache_path` printed by `blood pkg info duckdb --json`. The installed platform package also includes offline guides in `docs/` and two runnable examples in `starter/`. Copy `quickstart.blood` or `typed.blood` into a new app as `main.blood` and match the namespace to the app name. The typed example also needs `sql` and `duckdb.sql`.

The full source distribution includes the [native guide](https://github.com/crazy-treyn/bloody-duck/blob/master/docs/native-guide.md), [sales example](https://github.com/crazy-treyn/bloody-duck/blob/master/examples/sales/main.blood) and [build instructions](https://github.com/crazy-treyn/bloody-duck/blob/master/README.md). The optional adapters live in sibling packages.

[MIT license](LICENSE) · [DuckDB notice](src/duckdb/LICENSE) · [Third-party notices](DuckDB-THIRD-PARTY-NOTICES.txt)
