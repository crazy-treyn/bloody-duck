---
name: bloody-duck
description: Use Bloody Duck to embed DuckDB in Blood applications. Use for duckdb, duckdb.sql, duckdb.arrow or duckdb.web setup, static linking, parameter binding, transactions, streaming, parallel queries, connection pools, bulk writes, CSV/JSON/Parquet, browser Wasm, S3 and integration tests.
---

# Bloody Duck

Use `duckdb` for native apps and `duckdb.web` for browser Wasm. This experimental client targets Blood 0.0.28 and DuckDB 2.0.1 — do not use in production. Native code uses the unstable v2 C API.

## Setup and tutorials

1. Check for [Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28) before creating a project. If `blood` is missing, install the compiler for your platform and put it on `PATH`. With an existing launcher on Linux or macOS, use `blood toolchain install 0.0.28` if needed. Leave global defaults alone.
2. Inspect `package.blood`, any enclosing `workspace.blood` and `package.lock`. For a new [native](#native-quickstart) app run `blood new my_app`. For [Wasm](#browser-wasm) run `blood new --lib sales_web`, substituting `files_web` for CSV or `stream_web` for Parquet. Enter the new project and run `blood toolchain use 0.0.28`. **Check both `blood --version` and the manifest pin before adding packages.** Report any mismatch.
3. On a fresh checkout with a lockfile, run `blood pkg fetch`. If it refers back to itself after an intentional compiler change, confirm the version, run `blood pkg lock` then `blood pkg fetch` and review the lockfile diff. Keep the `.blood` store.
4. Install only missing packages. With SQL or Arrow, [pin the driver and adapter together](#optional-native-adapters) from the start. Run the checks for the chosen target and report the results. Offer tutorials and a local copy of this skill.

To inspect an installed package, run `blood pkg info duckdb --json` and substitute the package name for `duckdb` as needed. Read its README and public definitions under `cache_path` (`src/` for native and web, package root for SQL and Arrow). Keep edits outside the cache.

If the Blood language skill is missing from your agent, read `SKILL.md` at the “Agent skill” path printed by `blood toolchain use`. The default compiler points to `~/.blood/default/share/skill/SKILL.md`. Use the project version when it differs.

### Copy the Bloody Duck skill into a project

The native `duckdb` package includes this skill. To install a local copy on Linux or macOS, define this function in the project root. It leaves the package cache and any existing copy intact.

```sh
copy_bloody_duck_skill() (
    case "$2" in .agents/skills|.claude/skills) ;; *) return 2 ;; esac
    info=$(blood pkg info duckdb --json) || return 1
    cache=$(printf '%s' "$info" | python3 -c 'import json,sys; print(json.load(sys.stdin)["cache_path"])') || return 1
    src="$cache/skills/bloody-duck"
    dst="$2/bloody-duck"
    test -f "$src/SKILL.md" || return 1
    mkdir -p "$2" && mkdir "$dst" &&
        cp -R "$src/." "$dst/" && chmod -R u+rwX "$dst"
)
```

For native projects, run `copy_bloody_duck_skill duckdb .claude/skills` (Claude Code) or `copy_bloody_duck_skill duckdb .agents/skills` (`.agents` clients). For browser-only projects, download `SKILL.md` directly from `https://raw.githubusercontent.com/crazy-treyn/bloody-duck/v0.2.2/pkg/duckdb/skills/bloody-duck/SKILL.md`.

### Tutorials

**If asked for a tutorial**, offer these choices, then load only the one picked and build it with the user step by step:

| Tutorial | Builds |
| --- | --- |
| [Quickstart](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/examples/quickstart/README.md) | A CLI that binds parameters and prints a total |
| [Transactions and cursors](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/examples/sales/example_tests.blood) | An atomic batch insert and a streaming read, with tests |
| [Files](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/native-guide.md#read-and-write-parquet-csv-and-json) | Parquet, CSV and JSON reads and writes |
| [Browser app](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/web/README.md) | A Wasm page that runs SQL locally |

## Native quickstart

After [setup](#setup-and-tutorials), add `duckdb` from `v0.2.2`, then download and verify the DuckDB v2.0.1 static archives once per machine. `blood check` and `blood lint` work even before `LIBRARY_PATH` / `LIB` is set.

```sh
blood pkg add github:crazy-treyn/bloody-duck@v0.2.2 --path pkg/duckdb --allow-ffi
```

**Linux x86-64** (glibc, x86-64-v3 / AVX2, Clang 18+, libstdc++ headers):

```sh
mkdir -p ~/.cache/duckdb-v2.0.1
curl -fsSL https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-static-libs-linux-amd64.tar.gz -o /tmp/duckdb.tar.gz
echo "2d5655fd5948dfb0cd16df5fc8f7cdf0b37948374cf0629af995cf4a5e3a4c82  /tmp/duckdb.tar.gz" | sha256sum --check
tar -xzf /tmp/duckdb.tar.gz -C ~/.cache/duckdb-v2.0.1
export LIBRARY_PATH="$HOME/.cache/duckdb-v2.0.1"
```

**macOS 15+ Apple Silicon** (Xcode Command Line Tools):

```sh
mkdir -p ~/Library/Caches/duckdb-v2.0.1
curl -fsSL https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-static-libs-osx-arm64.tar.gz -o /tmp/duckdb.tar.gz
echo "adaada35202db67d010b06277320aa700f1313d9997b549a948349c9fd749a41  /tmp/duckdb.tar.gz" | shasum -a 256 --check
tar -xzf /tmp/duckdb.tar.gz -C ~/Library/Caches/duckdb-v2.0.1
export LIBRARY_PATH="$HOME/Library/Caches/duckdb-v2.0.1"
```

**Windows x64** (x86-64-v3 / AVX2, Clang 16+, LLD, MSVC + Windows SDK, x64 Developer PowerShell):

```powershell
$dir = "$env:LOCALAPPDATA\duckdb-v2.0.1-md"
New-Item -ItemType Directory -Force $dir | Out-Null
curl.exe -fsSL https://github.com/crazy-treyn/bloody-duck/releases/download/v0.2.2/duckdb-2.0.1-windows-x64-md.tar.gz -o "$dir\duckdb.tar.gz"
if ((Get-FileHash "$dir\duckdb.tar.gz" -Algorithm SHA256).Hash -ne '9290ACB93FC9AD0C743C5974DBCD64267534A92BEA22AB84C4A61EB468FB68AD') { throw 'Checksum mismatch' }
tar.exe -xzf "$dir\duckdb.tar.gz" -C $dir
$env:LIB = "$dir;$env:LIB"
```

Use `duckdb` directly without an import. Provide `{ duckdb.Engine }` in the test or entry point. Close each linear handle exactly once with `defer` immediately after opening it.

- **New app.** Paste the example below the namespace in `main.blood`.
- **Existing app.** Put both `order_count` and the test in a new temporary `*_tests.blood` file in the app’s source directory. Use the app’s namespace.

Run `blood check` and `blood test -k "bind an order and read it back"`. Confirm the test ran. Remove any temporary test file afterwards unless the user wants to keep it.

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

In `pub fn main() -> u8`, provide `{ duckdb.Engine, std.sys.Host }` and match `try` on a fallible helper. Return 0 on success and report the error before returning 1 on failure. Find runnable examples in [examples/quickstart/main.blood](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/examples/quickstart/main.blood) and [examples/typed/main.blood](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/examples/typed/main.blood). In a new app, copy one to `main.blood` and match its namespace to the package name. Keep or adapt its tests when changing the query. `std.os.args()` starts at the first user argument. A `duckdb.Error` carries `message` and `code`: positive for DuckDB, −2 for driver checks, or `duckdb.CLOSED`, `duckdb.POOL_TIMEOUT` and `duckdb.CANCELLED` from a pool.

## Choose a native operation

| Need | Call |
| --- | --- |
| Changed row count | `conn.exec(sql)?` or `conn.exec_params(sql, params)?` |
| One row, one column | `conn.scalar(sql, params)?` returns `duckdb.Value`, including `.Null`. Use `[]` for no parameters. |
| Exactly one non-null BIGINT | `conn.scalar_i64(sql)?` or `conn.scalar_i64_params(sql, params)?` |
| Small owned result | `let result = conn.query(sql, params)?` gives `result.names` and `result.rows`. Check length before indexing. |
| Many rows | Aggregate in SQL first. For client work use `each_chunk` below or `conn.scan(sql)?` with `defer duckdb.Cursor.close(move cursor)` and `while cursor.next()? { … }`. |
| Bulk writes | Fill `conn.column_batch` (flat) or `conn.column_tree` (nested), then `conn.insert_columns(table, names, mut batch)?` or `conn.insert_columns_into(duckdb.TableRef { schema: "raw", table }, names, mut batch)?`. Call `batch.reset()?` to reuse the batch across chunks, or close and allocate a fresh one. |

- Bind data with `?` and `.Int`, `.Text`, `.Bool`, `.Null`, etc. Clone borrowed strings for `.Text`. Allowlist dynamic identifiers. Keep SQL trusted. Only `exec_script` and `exec_script_indexed` accept multiple statements.
- `sum(BIGINT)` returns HUGEINT. Use `scalar` to preserve it, or `coalesce(sum(cents), 0)::BIGINT` if zero is appropriate for empty input and the total fits.
- Open a file once with `duckdb.open(path)?`. For parallel work see [below](#run-queries-in-parallel). Close cursors and Arrow readers before reusing the connection.
- To cancel, pass `let control = conn.control()?` to another task and call `control.interrupt()?`. A control is copyable and needs no close. Once the session has ended, `interrupt` returns `false` and `progress` returns `.None`.
- Core functions, ICU (timezones/calendars/`TIMESTAMPTZ` casts), Parquet, and JSON are registered automatically on first open (CSV needs no registration either). Ordinary dynamic-libc Linux, macOS, and Windows builds also support runtime `INSTALL`/`LOAD` of external DuckDB extensions (`duckdb.loadable_extensions_enabled()` reports availability; static Linux glibc builds disable `dlopen`-based extensions). Bind paths as in `conn.scalar_i64_params("SELECT count(*) FROM read_parquet(?)", [.Text(path.clone())])?`.
- For known CSV layouts specify `auto_detect=false`, delimiter, quote, escape and column types. Automatic dialect detection can accept an unmatched quote. Explicit columns match by position, so validate header names in order before importing a known feed. Typed NDJSON can coerce `399.7` into `400`. For strict JSON integers check `json_type` before casting. Bind export paths with `COPY (…) TO (?)`. See [checked CSV and NDJSON to Parquet](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/native-guide.md#read-and-write-parquet-csv-and-json).
- Even in memory, the engine can access host files. For read-only files without exports, use `duckdb.open_read_only(path)?` (sets `read_only: true` and `external_access: false`). For apps without file imports or exports, consider `duckdb.open_with(path, duckdb.Config { external_access: false })?`. Auto-install, auto-load, community/unsigned extensions, and persistent secrets all default to `false`, and `async_threads` is bounded by default. Use `e.kind()` (`duckdb.ErrorKind`) for structured error classification and `conn.exec_script_indexed(sql)` to identify the 1-based failing statement in scripts.

## Reuse statements and group writes

Prepare once per repeated query. A helper that calls `conn.tx` takes `mut conn: duckdb.Connection`. Call it with `mut conn`. Neither `stmt.exec_many` nor `exec_script` is atomic by itself. Inside `conn.tx`, use the supplied connection. Normal return commits, including early return. Propagate failures with `?` or `fail` to roll back. Avoid nested transactions, manual transaction control and live streams. Use scoped chunks instead (`false` stops early). When testing rollback, give `try` a concrete type, for example `let failed: Result<u64, duckdb.Error> = try conn.tx { … }`.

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
            let rows_seen: u64 = 0
            tx.each_chunk("SELECT cents FROM ledger") { c: duckdb.Cursor =>
                rows_seen += c.row_count()
                sum += c.sum_i64(0)?
                true
            }?
            assert rows_seen == 2
            sum
        }?
        assert total == 750
    }
}
```

For named parameters, exact types, vector writes and progress see the [native guide](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/native-guide.md) and [API reference](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/native-api.md).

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
- `Pool.open(path, config)?` uses default engine settings. `Pool.open_with(path, db_config, config)?`, `Pool.open_read_only(path, config)?`, or `Pool.new(duckdb.open_with(path, db_config)?, config)?` set them. Use `Pool.shutdown_and_wait(pool)?` to stop accepting checkouts and wait for the database handle and active checkouts to close (fails with `duckdb.CANCELLED` if cancelled first). Each checkout is a new session. Use `conn.tx`, since a checkout that returns with an open transaction fails.
- A pool does not isolate untrusted SQL: global settings, `ATTACH`, secrets and extensions are shared. Plain `SET` changes a setting for everyone if DuckDB keeps it globally, such as `default_order` or `threads`.
- Close every cursor and stream before `pool.with` returns. A checkout that leaves a `SELECT` not read to its end stops it and fails.
- A `SELECT` with a writing CTE (`WITH x AS (UPDATE … RETURNING …) SELECT …`) commits only when read to the end. Use `exec` or `query`.
- If `e.is_conflict()`, run the whole transaction again, a limited number of times.
- All connections share the engine's threads. With many queries at once try `duckdb.Config { threads: 1 }` and measure.

## Optional native adapters

Add optional adapters from the same release tag (`@v0.2.2`). One `package.lock` works across Linux, macOS, and Windows.

```sh
# Driver
blood pkg add github:crazy-treyn/bloody-duck@v0.2.2 --path pkg/duckdb --allow-ffi
```

Add only the adapters you need:

```sh
# Typed SQL
blood pkg add sql --caps Clock
blood pkg add github:crazy-treyn/bloody-duck@v0.2.2 --path pkg/sql-duckdb --name duckdb.sql --allow-ffi --caps Clock
```

```sh
# Arrow
blood pkg add arrow
blood pkg add github:crazy-treyn/bloody-duck@v0.2.2 --path pkg/arrow --name duckdb.arrow --allow-ffi
```

### Typed rows with sql.Db

Blood SQL literals bind `$value` as data. DuckDB diagnostics can show numbered parameters such as `$1`. Match derived field names to SQL columns. Escape Blood keywords as in `r#region` for `region`. Use `Option<T>` for nullable fields. Helpers that run a Blood SQL literal usually declare `needs { sql.Db } fails { sql.Error }`.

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
        let missing = sql"SELECT $customer AS customer, 0::BIGINT AS orders WHERE false".query_opt<OrderSummary>()?
        assert missing is .None
    }
}
```

Use `query_one<T>()` for one required row, `query_opt<T>()` for zero or one and `query_as<T>()` for a vector. The first two reject duplicates.

In a CLI, provide `duckdb.Engine` and `std.sys.Host` in `main`. Handle opening `duckdb.sql.Memory` separately from running queries. On a query failure, read `duckdb.sql.Diagnostics.last_error()` inside the layer for the native message. Local decode errors leave the previous diagnostic unchanged. Bind dates as text with `CAST($as_of AS DATE)` and return `day::VARCHAR` for a `str` field. See the [complete typed CLI](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/examples/typed/main.blood).

Use `duckdb.sql.Open(path)`, `duckdb.sql.OpenWith(path, config)`, or `duckdb.sql.OpenReadOnly(path)` in place of `duckdb.sql.Memory` for persistence. The SQL layer owns one connection, runs queries one at a time and materializes rows. For parallel queries use the native driver. Use `sql.tx` and the transaction handle it supplies when grouping SQL operations. A separate native in-memory database has its own tables.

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
- `next_view` borrows the current batch. `column.visit` lends typed views over DuckDB’s buffers synchronously. Return an owned value. Finish with all views before advancing or closing the reader. Check parent validity before interpreting nested children. `column.dictionary_keys()?` returns owned indices into `column.dictionary()?`. Null keys are `.None`. Pair them with `let labels = column.dictionary()?.utf8_values()?` to keep the dictionary's text after the reader closes. Each label is an `Option<str>`.
- If your decoder fails with `arrow.Error`, use `column.try_visit { a: duckdb.arrow.ArrayView => try decode(a) }?`. For a custom error, use `let result = column.visit { a: duckdb.arrow.ArrayView => try decode(a) }?` then `result?`.
- `sum_i64()?`, `min_i64()?` and `max_i64()?` expect BIGINT. Use `sum_f64()?` for DOUBLE and `null_count()?` for missing values. Cast integer list literals to `BIGINT[]` if needed. To sum only present lists, normalize null parents with `coalesce(payments, []::BIGINT[])` before flattening.
- `column.to_array()?` retains one column. `reader.next_batch()?` **advances** and returns the next owned `arrow.RecordBatch`. Use it from the start if you need the whole batch later.
- `duckdb.arrow.append(conn, table, batch)?` (or `duckdb.arrow.append_into(conn, duckdb.TableRef { schema: "raw", table }, batch)?`) stages values by field name and inserts the whole batch atomically into an existing table (empty batches also validate destination existence and permissions). Use `reader.write_ipc_stream(arrow.IpcWriteOptions {}) { bytes: [u8] => ... }?` to stream Arrow IPC frames with bounded memory. Use a second connection for the sink if the reader is still active. Maps, unions and Arrow extension metadata need an explicit conversion before export.

## Verify a native app

Run `blood check`, `blood test` and `blood lint` (with `LIBRARY_PATH` or `LIB` pointing at the verified DuckDB v2.0.1 static libraries for link/run steps). Include empty, NULL and rollback cases as appropriate. For binaries, run the actual query and `blood build --release`. Keep the manifest and lockfile together. For link failures check `LIBRARY_PATH` / `LIB`, compiler version, and space in the temporary directory. See [docs/errors.md](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/errors.md). [Building from source](https://github.com/crazy-treyn/bloody-duck#build-from-source) is a separate workflow.

## Browser Wasm

After [setup](#setup-and-tutorials), install `duckdb.web` from `v0.2.2` (no `--allow-ffi` needed) and unpack the matching browser runtime ZIP (`bloody-duck-0.2.2-browser.zip`) from the `v0.2.2` GitHub Release. For custom builds, try `blood build` before installing extra tools. A launcher can supply `wasm-ld` even when the shell cannot find it. If linking fails, check Clang’s Wasm target and LLD.

```sh
blood pkg add github:crazy-treyn/bloody-duck@v0.2.2 --path web/duckdb.web
curl -fsSL https://github.com/crazy-treyn/bloody-duck/releases/download/v0.2.2/bloody-duck-0.2.2-browser.zip -o browser.zip
unzip -q browser.zip -d site
```

The unpacked `site/` contains matching workers, runtime, notices, extensions and prebuilt examples. On localhost run `python3 -m http.server 8000 --bind 127.0.0.1 --directory site`. Verify `/sales.html` shows `Revenue: 750 cents`. Report this as a packaged demo check. Preserve existing projects and run their own checks separately.

### Build a starter from source

| New library | Starter source on `v0.2.2` | Export pattern | Output | Page |
| --- | --- | --- | --- | --- |
| `sales_web` | `web/example/app.blood` | `sales_*` | `site/sales.wasm` | `/sales.html` |
| `files_web` | `web/files/app.blood` | `files_*` | `site/files.wasm` | `/files.html` |
| `stream_web` | `web/stream/app.blood` | `stream_*` | `site/stream.wasm` | `/stream.html` |

1. Use the project matching your starter. Pin `0.0.28`, add `web/duckdb.web`, and unpack `bloody-duck-0.2.2-browser.zip` into `site/`. Remove `site/SHA256SUMS` and the chosen prebuilt Wasm file (`site/sales.wasm`, `site/files.wasm`, or `site/stream.wasm`).
2. Replace `lib.blood` with the matching starter source from `https://raw.githubusercontent.com/crazy-treyn/bloody-duck/v0.2.2/<starter>`. Keep the Git dependency and add `ffi: Ffi { symbols: ["sales_*", "duckdb_next", "duckdb_receive"] }` in `package.blood`. Substitute `files_*` for CSV or `stream_*` for Parquet.
3. Run `blood check`, `blood test` and `blood lint`. Build with `blood build sales_web --target wasm32-unknown-unknown --emit cdylib --release -o site/sales.wasm` with the chosen library and output. Serve `site/` with same-origin workers and `application/wasm`. Check the matching page in a real browser.

### Custom apps

For a site without demo pages, keep only the runtime files listed in [docs/deployment.md](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/deployment.md). See [docs/browser.md](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/browser.md) for the column types, Wasm exports and JS calls.

- Import `loadApplication` and `attach` from `./engine.js`. Use one `duckdb.web.Client` per host. Await `host.drain()` after queueing work. Close the host before dropping the Blood handle.
- For local uploads follow `web/files/app.blood` and `web/files/files.js`. Enable `{ files: true }`, copy at most 16 MiB per Blood payload and free the temporary allocation in `finally`. After `register_file("upload.csv", bytes)` completes with `.Done`, query `files/upload.csv`. Enable `extensions: ['parquet']` for Parquet or `['json']` for JSON.
- For larger files follow `web/stream/app.blood` and `web/stream/stream.js`. Set `maxUploadBytes` on `attach` (up to 64 MiB). Call `await host.registerFile(name, bytes)` before the query and `await host.dropFile(name)` after consuming it. Await each file call between drains. Results and Blood payloads still have a 16 MiB ceiling.
- Match `client.complete` events to request IDs. Handle `.Failed(message)` and consume `.Result` or `.Batch` bytes inside the callback. Read Arrow with `duckdb.web.reader(data)`, `next_layout` and the typed views. For SQL `BOOLEAN`, use `duckdb.web.is_boolean(field)` and `duckdb.web.bool_view(batch, data, i)?.get(row)?` to handle `arrow.bool8` and packed booleans. Check nulls before access. Keep the cursor from `.Opened(cursor)` and check the schema with `duckdb.web.reader(data)` before the first batch. Request another batch with `next(cursor)`. A stream ends automatically on `.End` or a failed `next`. Use `close_stream` only to stop early.
- Use `exec` or `exec_prepared` for writes without output. Check transaction state before retrying after delivery failure. For `insert_arrow` match names in table order or stage and insert `BY NAME`. See the [browser guide](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/browser.md).

### Remote Parquet in the browser

Pass `extensions: ['parquet']` to `attach` or `openEngine`. Query `read_parquet('remote/sales.parquet')` using an alias granted by the host.

- Public HTTPS objects use `remoteFiles: { 'sales.parquet': publicHttpsUrl }`.
- For experimental read-only private access prefer `presignedFiles: { 'sales.parquet': signedGetUrl }`. For multiple S3 keys use exact `s3://bucket/key` mappings in `remoteFiles` and `s3: { region, credentials: getSession }`. Never embed or log secrets or signed URLs.
- Follow the [remote data guide](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/remote-data.md) for providers, expiry, CORS and worker CSP. Verify HTTP 206 range reads and anonymous denial for private objects. Close active streams before new statements. Grant changes can invalidate streams on other connections. Close affected streams and explicitly reissue the read.
