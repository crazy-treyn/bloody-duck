---
name: duckdb-blood
description: Embed DuckDB in Blood applications with duckdb-blood. Use for package setup, static linking, browser Wasm, remote Parquet on S3, parameterized queries, transactions, Blood SQL, Arrow views or batch ingestion, and tests of those integrations.
---

# DuckDB for Blood

Use this skill for the experimental Blood client. This snapshot targets Blood 0.0.22 and DuckDB 2.0.1. The native client uses unstable v2 C functions. The browser client uses a pinned DuckDB-Wasm build. Respect the app’s pinned versions. Both clients check their engine version at startup.

## Browser applications

- For browser Wasm use `blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/wasm32 --path duckdb.web`. The package has no native FFI grant. Inspect `blood pkg info duckdb.web --json` and read `README.md`, `src/` and `starter/app.blood` under `cache_path`. Keep edits outside the cache. See the [browser guide](https://github.com/crazy-treyn/duckdb-blood/tree/master/web).
- Copy the packaged `browser/` assets to the site's static output. Serve `.wasm` as `application/wasm` with the worker on the same origin. Keep `NOTICE.txt`. The app declares its exported symbols in its own `ffi` block. Use `blood build sales_web --target wasm32-unknown-unknown --emit cdylib --release -o site/sales.wasm` for the starter. Run `sales.html` in a real browser and check for `Revenue: 750 cents`.
- Import `loadApplication` and `attach` from `./engine.js`. Give one `duckdb.web.Client` to each host. Export `duckdb_next` and `duckdb_receive` as in the starter. Drain after each event that queued work. Process `client.complete` and handle `.Failed` in Blood. Read `.Result` and `.Batch` bytes during the callback. Request one batch per `next`. Handle `.End` or close early. Close the host before dropping the app handle.
- Prefer `exec` or `exec_prepared` for writes with no needed output. A result delivery failure can follow a successful write. Check the transaction state before retrying. For `insert_arrow` appends supply matching names in table order. For reordered input create a staging table and use `INSERT INTO sales BY NAME SELECT * FROM staging`.
- For remote Parquet, set `extensions: ['parquet']` and map a simple file name to a public HTTPS URL in `remoteFiles`. Use `read_parquet('remote/name.parquet')`. Grant the exact URL in the worker's `connect-src` policy. Check HEAD and ranged GET, CORS, HTTP 206 and query results in a browser. Keep SQL trusted and AWS credentials out of the page. Native driver instructions below apply to desktop and server builds.

## Work from the app package

- Check `blood --version`, `package.blood`, any enclosing `workspace.blood` and its lock. For an installed client, `blood pkg info duckdb --json` gives the exact commit and `cache_path`. Read public definitions in `cache_path/src/` for the native driver. Query `duckdb.arrow` or `duckdb.sql` separately for adapter signatures. Their `.blood` files are directly in the respective `cache_path` directories. Edit application sources outside the package cache.
- For a new dependency select the host branch and run **one** command from the package directory. Use Git credentials with read access to the repository. The package ships native libraries. No installer, Python, compiler wrapper, environment variables or system DuckDB are needed.

| Build target | Command |
| --- | --- |
| Linux x86-64 glibc, AVX2 | `blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/linux-x64 --path duckdb --allow-ffi` |
| macOS 15+ Apple Silicon | `blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/macos-arm64 --path duckdb --allow-ffi` |
| Windows x64, AVX2 | `blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/windows-x64 --path duckdb --allow-ffi` |

- Blood exposes the `duckdb` namespace directly. Commit `package.blood` and `package.lock`. On a fresh checkout run `blood pkg fetch`. A lockfile selects a platform. Keep the same platform and revision for every adapter. Confirm the requested target before changing an existing pin.
- For Arrow, repeat the matching command with `--path duckdb.arrow` in place of `--path duckdb`. For SQL, add `blood pkg add sql --caps Clock`, then repeat the driver command with `--path duckdb.sql` and append `--caps Clock`. Keep `--allow-ffi` on DuckDB packages. Leave unrelated grants alone.
- When the branch advances, use the driver's `source.commit` from `blood pkg info duckdb --json`. To stay on that commit, change the DuckDB dependencies from `branch` to the same `rev`, run `blood pkg lock`, and add adapters with `--rev <SHA>`. For an intentional upgrade, `blood pkg update` updates all branch dependencies together. Review the whole lockfile.
- Run ordinary `blood test`, `blood run` and `blood build --release` from the app. Large native archives can disable Blood’s test verdict cache. The tests still run. When modifying the driver's source checkout on `master`, use its [contributor instructions](https://github.com/crazy-treyn/duckdb-blood#build-from-source).

## Pick the smallest API that fits

| Need | Use |
| --- | --- |
| One statement or one value | `conn.exec_params(sql, params)?`, `conn.scalar(sql, params)?` or `conn.scalar_i64_params(sql, params)?` |
| Repeated lookups | Prepare once, reuse the statement and defer its close |
| A small result to retain | `conn.query(sql, params)?` returns owned `names` and `rows` |
| Scan or aggregate many rows | Prefer a SQL aggregate, or `conn.each_chunk` with vector operations for client-side work |
| Bulk insert | `conn.column_batch` for flat columns, `conn.column_tree` for nested vectors, or `duckdb.arrow.append` for an existing batch |
| An app already using `sql.Db` | Provide `duckdb.sql.Memory` or `duckdb.sql.Open(path)` alongside `duckdb.Engine` |

Add tests under the package’s existing `namespace`. Provide services at a test or application boundary. Native helpers usually declare `needs { duckdb.Engine } fails { duckdb.Error }`. Close each linear resource exactly once. Declare a consuming `defer` immediately after a successful open.

```blood
test "bind a value and reuse an embedded statement" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE orders(id BIGINT, cents BIGINT)")?
        let _ = conn.exec_params("INSERT INTO orders VALUES (?, ?)", [.Int(7), .Int(250)])?
        let stmt = conn.prepare("SELECT count(*) FROM orders WHERE id = ?")?
        defer duckdb.Statement.close(move stmt)
        assert stmt.scalar_i64([.Int(7)])? == 1
        assert stmt.scalar_i64([.Int(8)])? == 0
    }
}
```

- Use `duckdb.open(path)?` for a database file. For JSON or Parquet, call `duckdb.enable_json()?` or `duckdb.enable_parquet()?` before opening the first database. In-memory databases also have filesystem access by default.
- Bind values through `?` and `duckdb.Value`. For a borrowed `str` parameter use `.Text(customer.clone())` to supply an owned value. In Blood SQL use `sql"… $value …"` for binding. Handle identifiers separately. `exec_script` is for trusted SQL and gives no implicit transaction.
- `scalar_i64` requires exactly one non-null BIGINT. DuckDB widens `sum(BIGINT)` to HUGEINT. Use the native `scalar` for exact results, or `sum(cents)::BIGINT` when the total fits. Handle empty-input NULL explicitly.
- Use one connection per concurrent worker. Finish or close a cursor or reader before reusing its connection. Inside `conn.tx { tx: duckdb.Connection => … }?`, operate on `tx` and propagate failures with `?` for rollback. Use `tx.each_chunk` for a scoped scan. DuckDB 2.0.1 has no savepoints. Keep managed transactions flat.

## Use typed SQL when the app provides sql.Db

Give each result column the derived field’s name. Use `Option<T>` for nullable fields. Helpers that run a Blood SQL literal usually declare `needs { sql.Db } fails { sql.Error }`.

```blood
@derive(sql.Row)
priv struct OrderSummary {
    pub customer: str
    pub orders: i64
}

test "read a typed order summary" {
    provide { duckdb.Engine, duckdb.sql.Memory } {
        let customer = "O'Brien"
        let row = sql"SELECT $customer AS customer, count(*) AS orders FROM range(3)".query_one<OrderSummary>()?
        assert row.customer == customer && row.orders == 3
    }
}
```

The SQL layer owns its connection and materializes rows. Use `sql.tx` and the transaction handle it supplies when grouping SQL operations. A separate native in-memory database has its own tables.

## Choose Arrow ownership explicitly

```blood
test "read list values through borrowed Arrow columns" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let reader = duckdb.arrow.query(mut conn, "SELECT [i, NULL] AS xs FROM range(5) t(i)", 2)?
        defer duckdb.arrow.Reader.close(move reader)
        let total: i64 = 0
        while reader.next_view()? is .Some(batch) {
            let xs = batch.column(0)?
            let items = xs.child(0)?
            total += (items.sum_i64()? ?? 0)
        }
        assert total == 10
    }
}
```

- For parameterized reads use `duckdb.arrow.query_prepared(mut stmt, params, batch_size)?`. Arrow helpers can also fail with `arrow.Error`.
- `next_view` borrows the current batch. `column.visit` lends typed views over DuckDB’s buffers synchronously. Return an owned value. Finish with all views before advancing or closing the reader. Check parent validity before interpreting nested children. A dictionary key indexes `column.dictionary()?`.
- `sum_i64()` expects a BIGINT column. Cast integer list literals to `BIGINT[]` if needed. To sum only present lists, normalize null parents with `coalesce(payments, []::BIGINT[])` before flattening.
- `column.to_array()?` retains one column. `reader.next_batch()?` **advances** and returns the next owned `arrow.RecordBatch`. Use it from the start if you need the whole batch later.
- `duckdb.arrow.append(conn, table, batch)?` stages values by field name and inserts the whole batch atomically into an existing table. Use a second connection for the sink if the reader is still active. Maps, unions and Arrow extension metadata need an explicit conversion before export.

## Verify the change

Run `blood test`, then `blood check`, `blood lint` and a release build for executables. Cover null, empty and failure cases when relevant. For linker errors, confirm the compiler, package branch and build target using the [install guide](https://github.com/crazy-treyn/duckdb-blood#install-in-your-application). Check that the cached driver contains its `native/` directory. Run `blood pkg fetch` to verify the locked files.
