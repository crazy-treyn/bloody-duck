---
name: duckdb-blood
description: Embed DuckDB in Blood applications. Use for duckdb, duckdb.sql, duckdb.arrow or duckdb.web setup, static linking, parameter binding, transactions, streaming, parallel queries, connection pools, bulk writes, CSV/JSON/Parquet, browser Wasm, S3 and integration tests.
---

# DuckDB for Blood

Use `duckdb` for native apps and `duckdb.web` for browser Wasm. This experimental client targets Blood 0.0.23 and DuckDB 2.0.1. Native code uses the unstable v2 C API.

## Setup and tutorials

When the user asks for setup, follow these steps.

1. Check `blood --version`. If Blood is missing, point the user to [Blood 0.0.23](https://github.com/anomalyco/blood/releases/tag/v0.0.23).
2. In an existing app, check `package.blood`, any enclosing `workspace.blood` and `package.lock`. Respect the project's pins. Run `blood pkg fetch` on a fresh checkout.
3. Follow the [native quickstart](#native-quickstart) unless the project or request targets [browser Wasm](#browser-wasm). Create a project only if there isn't one. Add only missing packages, including any [requested native adapters](#optional-native-adapters).
4. Run the check for that target and report what passed or failed. Offer tutorials and ask whether to install this skill in the project.

To inspect an installed package, run `blood pkg info duckdb --json` and substitute the package name for `duckdb` as needed. Read its README and public definitions under `cache_path` (`src/` for native and web, package root for SQL and Arrow). Keep edits outside the cache.

To install the skill, copy `skills/duckdb-blood/` from the package's `cache_path` into `.agents/skills/` (Codex) or `.claude/skills/` (Claude Code) and make the copy writable. Blood's language skill is in `~/.blood/default/share/skill`.

**If asked for a tutorial**, offer these choices, then load only the one picked and build it with the user step by step:

| Tutorial | Builds |
| --- | --- |
| [Quickstart](https://github.com/crazy-treyn/duckdb-blood/blob/master/examples/quickstart/README.md) | A CLI that binds parameters and prints a total |
| [Transactions and cursors](https://github.com/crazy-treyn/duckdb-blood/blob/master/examples/sales/example_tests.blood) | An atomic batch insert and a streaming read, with tests |
| [Files](https://github.com/crazy-treyn/duckdb-blood/blob/master/docs/native-guide.md#read-and-write-parquet-csv-and-json) | Parquet, CSV and JSON reads and writes |
| [Browser app](https://github.com/crazy-treyn/duckdb-blood/blob/master/web/README.md) | A Wasm page that runs SQL locally |

## Native quickstart

For a new app run `blood new my_app` then `cd my_app`. If the driver is missing, run one command for the target. The package includes DuckDB’s static libraries. Use Git with repository access. No system DuckDB or compiler wrapper is needed.

| Build target | Command |
| --- | --- |
| Linux x86-64 glibc, AVX2, Clang 16+, libstdc++ headers | `blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/linux-x64 --path duckdb --allow-ffi` |
| macOS 15+ Apple Silicon, Xcode Command Line Tools | `blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/macos-arm64 --path duckdb --allow-ffi` |
| Windows x64, AVX2, Clang 16+, LLD, MSVC and Windows SDK in x64 Developer PowerShell | `blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/windows-x64 --path duckdb --allow-ffi` |

Use `duckdb` directly without an import. Provide `{ duckdb.Engine }` in the test or entry point. Close each linear handle exactly once with `defer` immediately after opening it.

- **New app.** Paste the example below the namespace in `main.blood`.
- **Existing app.** Put both `order_count` and the test in a new temporary `*_tests.blood` file in the app’s source directory. Use the app’s namespace.

Run `blood test -k "bind an order and read it back"` and confirm the test ran and passed. In an existing app, remove the temporary file unless the user wants to keep it.

```blood
priv fn order_count(conn: duckdb.Connection, customer: str) -> i64 needs { duckdb.Engine } fails { duckdb.Error } {
    conn.scalar_i64_params("SELECT count(*) FROM orders WHERE customer = ?", [.Text(customer.clone())])?
}

test "bind an order and read it back" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let _ = conn.exec("CREATE TABLE orders(customer VARCHAR, cents BIGINT)")?
        let customer = "O'Brien"
        assert conn.exec_params("INSERT INTO orders VALUES (?, ?)", [.Text(customer.clone()), .Int(250)])? == 1
        assert order_count(conn, customer)? == 1
        assert order_count(conn, "unknown")? == 0
    }
}
```

In `pub fn main() -> u8`, provide `{ duckdb.Engine, std.sys.Host }` and match `try` on a fallible helper. Return 0 on success and report the error before returning 1 on failure. See the [sales executable](https://github.com/crazy-treyn/duckdb-blood/blob/master/examples/sales/main.blood). A `duckdb.Error` carries `message` and `code`: positive for DuckDB, −2 for driver checks, or `duckdb.CLOSED`, `duckdb.POOL_TIMEOUT` and `duckdb.CANCELLED` from a pool.

## Choose a native operation

| Need | Call |
| --- | --- |
| Changed row count | `conn.exec(sql)?` or `conn.exec_params(sql, params)?` |
| One row, one column | `conn.scalar(sql, params)?` returns `duckdb.Value`, including `.Null`. Use `[]` for no parameters. |
| Exactly one non-null BIGINT | `conn.scalar_i64(sql)?` or `conn.scalar_i64_params(sql, params)?` |
| Small owned result | `let result = conn.query(sql, params)?` gives `result.names` and `result.rows`. Check length before indexing. |
| Many rows | Aggregate in SQL first. For client work use `each_chunk` below or `conn.scan(sql)?` with `defer duckdb.Cursor.close(move cursor)` and `while cursor.next()? { … }`. |
| Bulk writes | Fill `conn.column_batch` (flat) or `conn.column_tree` (nested), then `conn.insert_columns(table, names, mut batch)?`. Close each batch and allocate a fresh one after insertion. |

- Bind data with `?` and `.Int`, `.Text`, `.Bool`, `.Null`, etc. Clone borrowed strings for `.Text`. Allowlist dynamic identifiers. Keep SQL trusted. Only `exec_script` accepts multiple statements.
- `sum(BIGINT)` returns HUGEINT. Use `scalar` to preserve it, or `coalesce(sum(cents), 0)::BIGINT` if zero is appropriate for empty input and the total fits.
- Open a file once with `duckdb.open(path)?`. For parallel work see [below](#run-queries-in-parallel). Close cursors and Arrow readers before reusing the connection.
- To cancel, pass `let control = conn.control()?` to another task and call `control.interrupt()?`. A control is copyable and needs no close. Once the session has ended, `interrupt` returns `false` and `progress` returns `.None`.
- Call `duckdb.enable_parquet()?` or `duckdb.enable_json()?` before the first open. CSV needs no registration. Bind paths as in `conn.scalar_i64_params("SELECT count(*) FROM read_parquet(?)", [.Text(path.clone())])?`.
- Even in memory, the engine can access host files. For apps without file imports or exports, consider `duckdb.open_with(path, duckdb.Config { external_access: false })?`. Read-only mode alone still allows exports.

## Reuse statements and group writes

Prepare once per repeated query. Neither `stmt.exec_many` nor `exec_script` is atomic by itself. Inside `conn.tx`, use the supplied connection. Normal return commits, including early return. Propagate failures with `?` or `fail` to roll back. Avoid nested transactions, manual transaction control and live streams. Use scoped chunks instead (`false` stops early).

```blood
test "write atomically and scan scoped chunks" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE ledger(cents BIGINT)")?
        let total = conn.tx { tx: duckdb.Connection =>
            let stmt = tx.prepare("INSERT INTO ledger VALUES (?)")?
            defer duckdb.Statement.close(move stmt)
            let rows: Vec<Vec<duckdb.Value>> = [[.Int(250)], [.Int(500)]]
            assert stmt.exec_many(rows.view_of())? == 2
            let sum: i64 = 0
            tx.each_chunk("SELECT cents FROM ledger") { c: duckdb.Cursor =>
                sum += c.sum_i64(0)?
                true
            }?
            sum
        }?
        assert total == 750
    }
}
```

For named parameters, exact types, vector writes and progress see the [native guide](https://github.com/crazy-treyn/duckdb-blood/blob/master/docs/native-guide.md) and [API reference](https://github.com/crazy-treyn/duckdb-blood/blob/master/docs/native-api.md).

## Run queries in parallel

Tasks borrow `db`, and each opens its own connection. Never share a `Connection`; the compiler refuses it.

```blood
priv fn count_region(db: duckdb.Database, area: i64) -> i64 needs { duckdb.Engine } fails { duckdb.Error } {
    let conn = db.connect()?
    defer duckdb.Connection.close(move conn)
    conn.scalar_i64_params("SELECT count(*) FROM orders WHERE region = ?", [.Int(area)])?
}

test "count each region in parallel" {
    provide { duckdb.Engine, std.tasks.PoolTasks } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE orders AS SELECT i % 2 AS region FROM range(100) t(i)")?
        let regions: Vec<i64> = [0, 1]
        let counts = std.tasks.par_map(regions.view_of(), |area: i64| try count_region(db, area))
        for count in move counts { assert count? == 50 }
    }
}
```

- `fork { f(db)? }`, `all { f(db, 0)?, f(db, 1)? }` and `par_map` all work. `par_map` closures cannot fail, so return `try f(db, k)` and unwrap afterwards.
- Use a `Pool` when many tasks need a connection with a limit and a timeout. Call `pool.with { mut conn: duckdb.Connection => … }?` from a named function. Blood refuses it directly inside `all` and `par_map`. For many repeated small queries keep a few workers, each with one connection and prepared statement, fed by a `std.sync.Channel`.
- `Pool.open(path, config)?` uses default engine settings. `Pool.new(duckdb.open_with(path, db_config)?, config)?` sets them. Each checkout is a new session. Use `conn.tx`, since a checkout that returns with an open transaction fails.
- A pool does not isolate untrusted SQL: global settings, `ATTACH`, secrets and extensions are shared. Plain `SET` changes a setting for everyone if DuckDB keeps it globally, such as `default_order` or `threads`.
- Close every cursor and stream before `pool.with` returns. A checkout that leaves a `SELECT` not read to its end stops it and fails.
- A `SELECT` with a writing CTE (`WITH x AS (UPDATE … RETURNING …) SELECT …`) commits only when read to the end. Use `exec` or `query`.
- If `e.is_conflict()`, run the whole transaction again, a limited number of times.
- All connections share the engine's threads. With many queries at once try `duckdb.Config { threads: 1 }` and measure.

## Optional native adapters

Repeat the driver command with `--path duckdb.arrow` for Arrow. For typed SQL first run `blood pkg add sql --caps Clock`, then use the driver command with `--path duckdb.sql` and append `--caps Clock`. Keep `--allow-ffi` on each DuckDB package.

Use one platform and commit per lockfile. If the branch advanced, read `source.commit` from the installed driver’s package info. Replace DuckDB `branch` entries with that same `rev`, run `blood pkg lock`, then add adapters with `--rev <SHA>` instead of `--branch …`. Use `blood pkg update` only for intentional upgrades as it updates all branch dependencies.

### Typed rows with sql.Db

Blood SQL literals bind `$value` as data. Give each result column the derived field’s name. Use `Option<T>` for nullable fields. Helpers that run a Blood SQL literal usually declare `needs { sql.Db } fails { sql.Error }`.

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

Use `duckdb.sql.Open(path)` in place of `duckdb.sql.Memory` for persistence. The SQL layer owns one connection, runs queries one at a time and materializes rows. For parallel queries use the native driver. Use `sql.tx` and the transaction handle it supplies when grouping SQL operations. A separate native in-memory database has its own tables.

### Arrow views and owned batches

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

## Verify a native app

Run `blood test` (include empty, NULL and rollback cases as relevant), then `blood check`, `blood lint` and for binaries `blood run` and `blood build --release`. Commit the manifest and lockfile. Large archives can disable test caching. For link failures check the target, compiler and cached `native/` directory. Run `blood pkg fetch` to verify locked files. The [source checkout](https://github.com/crazy-treyn/duckdb-blood#build-from-source) uses a separate build workflow.

## Browser Wasm

Keep the client, workers and DuckDB-Wasm assets at one revision (here `@duckdb/duckdb-wasm` 1.33.1-dev136.0). Building Wasm requires Clang with WebAssembly support and `wasm-ld`.

For a new project, run `blood new --lib sales_web` and `cd sales_web`. For an existing app, work in its package directory. Skip `blood pkg add` if `duckdb.web` is already installed.

```sh
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/wasm32 --path duckdb.web
blood pkg info duckdb.web --json
```

**Existing app.** Preserve the app's source and site files. Serve `cache_path/browser/` on localhost with same-origin workers and `application/wasm`. Open `/sales.html` and check for `Revenue: 750 cents`. This verifies the packaged demo. Run the app's own checks separately and report which you ran.

**New starter project**

1. Copy the contents of `cache_path/browser/` into `site/`, including workers and `NOTICE.txt`. Replace only the newly generated `lib.blood` with `cache_path/starter/app.blood`. Keep the dependency without `--allow-ffi`. Add `ffi: Ffi { symbols: ["sales_*", "duckdb_next", "duckdb_receive"] }` to the app manifest.
2. Run `blood build sales_web --target wasm32-unknown-unknown --emit cdylib --release -o site/sales.wasm`. Serve `site/` on localhost or HTTPS with same-origin workers and `application/wasm`. Verify `/sales.html` shows `Revenue: 750 cents` in a browser.

**Custom apps.** Follow the [browser guide](https://github.com/crazy-treyn/duckdb-blood/blob/master/docs/browser.md).

- Import `loadApplication` and `attach` from `./engine.js`. Use one `duckdb.web.Client` per host. After enqueueing work, `await host.drain()`.
- Handle `client.complete` and `.Failed` in Blood. Consume `.Result` and `.Batch` bytes inside the callback. Request one batch per `next` until `.End` or close early. Close the host before dropping the app handle.
- Use `exec` or `exec_prepared` for writes without output. Check transaction state before retrying after delivery failure. For `insert_arrow` match names in table order or stage and insert `BY NAME`.

### Remote Parquet in the browser

Pass `extensions: ['parquet']` to `attach` or `openEngine`. Query `read_parquet('remote/sales.parquet')` using an alias granted by the host.

- Public HTTPS objects use `remoteFiles: { 'sales.parquet': publicHttpsUrl }`.
- For experimental read-only private access prefer `presignedFiles: { 'sales.parquet': signedGetUrl }`. For multiple S3 keys use exact `s3://bucket/key` mappings in `remoteFiles` and `s3: { region, credentials: getSession }`. Never embed or log secrets or signed URLs.
- Follow the [remote data guide](https://github.com/crazy-treyn/duckdb-blood/blob/master/docs/remote-data.md) for providers, expiry, CORS and worker CSP. Verify HTTP 206 range reads and anonymous denial for private objects. Close active streams before new statements. Grant changes can invalidate streams on other connections. Close affected streams and explicitly reissue the read.
