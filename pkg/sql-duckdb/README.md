# duckdb.sql

> [!WARNING]
> **duckdb.sql is experimental and pre-1.0 (`v0.2.0`) — do not use in production.** This adapter targets Blood 0.0.25 and DuckDB 2.0.1; Blood is in early pre-alpha. These interfaces can change without backward compatibility. Pin your dependencies and keep backups of important data.

Install Blood's `sql` package and `duckdb.sql` from the [same release tag](https://github.com/crazy-treyn/bloody-duck#optional-adapters) as `duckdb` (pass `--name duckdb.sql`, `--allow-ffi`, and `--caps Clock`):

```sh
blood pkg add sql --caps Clock
blood pkg add github:crazy-treyn/bloody-duck@v0.2.0 --path pkg/sql-duckdb --name duckdb.sql --allow-ffi --caps Clock
```

Use Blood's [SQL package](https://github.com/anomalyco/blood/tree/v0.0.25/pkg/sql) against an embedded DuckDB 2.0.1 database. This optional package supplies the `sql.Db` capability and `duckdb.sql.Diagnostics`. The native driver remains independent of Blood SQL and Arrow.

```blood
@derive(sql.Row)
pub struct Sale {
    pub name: str
    pub cents: i64
    pub note: Option<str>
}

test "read typed rows from DuckDB" {
    provide { duckdb.Engine, duckdb.sql.Memory } {
        sql.exec_script("CREATE TABLE sales(name VARCHAR, cents BIGINT, note VARCHAR)")?
        let name = "O'Brien"
        let price: i64 = 250
        assert sql"INSERT INTO sales VALUES ($name, $price, NULL)".exec()? == 1
        let sale = sql"SELECT note, name, cents FROM sales WHERE name = $name".query_one<Sale>()?
        assert sale.cents == price
        assert sale.note is .None
    }
}
```

Replace `duckdb.sql.Memory` with `duckdb.sql.Open("sales.duckdb")` for a persistent database, `duckdb.sql.OpenWith(path, config)` for explicit engine settings, or `duckdb.sql.OpenReadOnly(path)` for a read-only database with external file access disabled. For a workspace app, depend on `duckdb` and `duckdb.sql` with `allow_ffi: true`, and on `sql` with `source: .Blood`. Grant `caps: [.Clock]` on both `duckdb.sql` and `sql`. From a source checkout of the repository (not the installed package), run the [integration tests](adapter_tests.blood) from the repository root with `./scripts/with-duckdb.sh blood test --release pkg/sql-duckdb`.

## Optional lookups

Use `query_opt<T>()?` for a lookup that returns zero or one row. A missing row yields `.None`. Escape the Blood keyword `region` as `r#region` in the struct. The SQL column keeps its original name.

```blood
@derive(sql.Row)
pub struct RegionSeats {
    pub r#region: str
    pub seats: i64
}

test "look up an optional region with a reserved field name" {
    provide { duckdb.Engine, duckdb.sql.Memory } {
        sql.exec_script("""
            CREATE TABLE regions(code VARCHAR, region VARCHAR, seats BIGINT);
            INSERT INTO regions VALUES ('north', 'North', 12)
        """)?
        let code = "north"
        let found = sql"SELECT region, seats FROM regions WHERE code = $code".query_opt<RegionSeats>()?
        let .Some(north) = found else { assert false; return }
        assert north.r#region == "North"
        assert north.seats == 12
        let missing_code = "west"
        let missing = sql"SELECT region, seats FROM regions WHERE code = $missing_code".query_opt<RegionSeats>()?
        assert missing is .None
    }
}
```

For a required row, `query_one<T>()?` returns `sql.Error.NotFound` on an empty result. Both lookups fail with `sql.Error.Decode` for duplicates. For any number of rows, `query_as<T>()?` returns a `Vec<T>`.

## Run a typed CLI

In a new `typed_sales` app, install the three packages above. Copy [main.blood](https://github.com/crazy-treyn/bloody-duck/blob/master/examples/typed/main.blood) into the package root. If your app has another name, match the namespace to your manifest's entry point.

```sh
blood run
blood run -- 2026-02-03
```

The first run totals January sales. The second adds the February order for a total of $186.75.

```text
Sales as of 2026-01-31
2026-01-05 | O'Brien | $42.50 | paid
2026-01-12 | Acme Co | $27.00 | -
2026-01-20 | O'Brien | $18.25 | invoice 104
3 sales, total $87.75
```

- `main` provides `std.sys.Host` for arguments and output. The inner `provide { duckdb.Engine, duckdb.sql.Memory }` opens one database and connection. Failure to open exits with code 2.
- `Sale` uses `@derive(sql.Row)` with `Option<str>` for the nullable note. Bind dates as text, filter with `CAST($as_of AS DATE)` and select `sold_on::VARCHAR` for the string field.
- Try `blood run -- 2026-02-30`. The CLI prints DuckDB's conversion error and exits with code 1. DuckDB diagnostics show numbered parameters in binding order, so `$as_of` can appear as `$1`. Read `duckdb.sql.Diagnostics.last_error()` inside the layer before it closes. This also helps when a missing input file maps to `sql.Error.Connection`.

## Behavior and limits

- Each layer owns one connection and serializes access. Temporary tables and session settings survive between calls. A request outside the active transaction returns `sql.Error.Busy` while that transaction is in progress. A stale transaction ID or one from another layer returns `sql.Error.Transaction`, even for an empty batch.
- Statically linked core functions, ICU, JSON, and Parquet extensions are registered automatically when the engine opens, so timezone settings, `TIMESTAMPTZ` casts, `read_parquet`, `read_json`, and JSON functions work directly inside `duckdb.sql.Memory` and `duckdb.sql.Open(path)`.
- Use `sql.tx` or `sql.tx_write` for atomic work. Only `ReadOnly` sends `BEGIN TRANSACTION READ ONLY`; all other transaction modes send the same plain `BEGIN TRANSACTION`. Use the supplied transaction handle or `sql.InTx` inside the callback. DuckDB lacks savepoints. Nesting through `sql.InTx`/`sql.tx` fails with `sql.Error.Usage` from the savepoint path before issuing SQL; a second direct `Db.begin` on the same adapter layer while a transaction is active returns `sql.Error.Busy`.
- Use `sql.exec_script` for trusted setup commands outside a managed transaction. The adapter checks every statement in a script or batch before the first write and keeps the connection locked through execution. Later execution errors can leave earlier statements committed in autocommit mode. Use `sql.Batch.run_in` inside `sql.tx` for atomic batches.
- The adapter returns `sql.Error.Usage` for statements DuckDB classifies as transaction control, `EXPLAIN` or `PRAGMA`. DuckDB can classify an assignment such as `PRAGMA threads=1` as a setting and allow it. DuckDB can execute transaction commands inside `EXPLAIN ANALYZE` or the script loaded by `IMPORT DATABASE`, which it parses as a pragma. The C API exposes only the outer statement type. Use the native connection outside a managed transaction for query plans and imports.
- Query parameters support nulls, booleans, signed 64-bit integers, doubles, UTF-8 text and binary data. Unsupported extension parameters fail explicitly. Signed and unsigned integer results, including `HUGEINT` from `sum(BIGINT)`, decode to `sql.Val.Int` if they fit in an `i64`. Larger integers and native values without a portable representation produce `sql.Error.Decode`. A result the native driver cannot materialize, such as GEOMETRY or VARIANT, produces `sql.Error.Usage` with a native diagnostic. Use an explicit cast such as `price::VARCHAR` for a decimal, or use the native driver for exact wide and composite values.
- The adapter materializes rows and does not cache plans. Use the native driver's cursors and prepared statements for streaming scans or repeated queries.
- Call `duckdb.sql.Diagnostics.last_error()` for the last native error code and message on this layer. This snapshot is shared across callers and persists until another engine error. Local decoding failures in Blood SQL do not update it. Parser errors map to `Syntax`, binding and catalog errors to `Usage`, and conversion or range errors to `Decode`. DuckDB reports a single `Constraint` code for all constraint violations.
- The native engine has host file access even in memory mode. Bind data values and keep SQL text trusted.
