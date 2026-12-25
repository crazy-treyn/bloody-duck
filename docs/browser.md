# Browser guide and API reference

A guide and reference for running DuckDB inside a browser Web Worker with Blood (`duckdb.web`), Arrow IPC, and the JavaScript host (`engine.js`).

This project is experimental, pre-1.0, and unreleased. It is pinned to Blood 0.0.23 and DuckDB-Wasm 2.0.1 in `@duckdb/duckdb-wasm` `1.33.1-dev136.0`.

**What you need:** Blood 0.0.23 with Clang's WebAssembly target and `wasm-ld` (no `--allow-ffi` is required for `duckdb.web`), plus a static web host serving HTTPS or `localhost`. For public/private S3 reads, see [remote data](remote-data.md). For MIME types, CSP, headers, and limits, see [deployment](deployment.md).

## Install and build

```sh
blood new --lib sales_web
cd sales_web
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/wasm32 --path duckdb.web
blood pkg info duckdb.web --json
```

Open the reported `cache_path`. Copy `browser/` to your static site directory, and replace `lib.blood` with `starter/app.blood` from the installed package. Keep the Git dependency that `blood pkg add` wrote in your app's `package.blood`, and add the `ffi` block for your exports. For reference, the monorepo workspace manifest (`web/example/package.blood`) looks like:

```text
Package {
    name: "sales_web"
    src: "."
    deps: [Dep { name: "duckdb.web" }]
    ffi: Ffi { symbols: ["sales_*", "duckdb_next", "duckdb_receive"] }
}
```

Build the WebAssembly library (it must have no imports):

```sh
blood build sales_web --target wasm32-unknown-unknown --emit cdylib --release -o site/sales.wasm
```

Open `/sales.html` over HTTPS or `localhost`. Expected output: `Revenue: 750 cents`.

## How Blood and the JS host talk

Blood owns the query state and reads Arrow IPC results. The JS host owns the Web Worker and drives the request queue asynchronously.

The Blood side exports `duckdb_next` and `duckdb_receive` alongside your application exports (`sales_open`, `sales_close`, `sales_total`). Copy of the verified starter callbacks from `web/example/app.blood`:

```text
@export("duckdb_next")
pub fn next(handle: u64, mut out: [u8]) -> u32 {
    let .Some(app) = std.hot.try_box_take<App>(handle) else { return 0 }
    defer { std.hot.box_put<App>(handle, move app) }
    app.client.write_request(mut out)
}

@export("duckdb_receive")
pub fn receive(handle: u64, id: u32, status: u32, resource: u32, data: [u8]) -> bool {
    let .Some(app) = std.hot.try_box_take<App>(handle) else { return false }
    defer { std.hot.box_put<App>(handle, move app) }
    let event = app.client.complete(id, status, resource, data) ?? return false
    match event.outcome {
        .Connected(conn) => {
            let _ = app.client.query(conn, "SELECT sum(cents)::BIGINT FROM (VALUES (250), (500)) AS sales(cents)") ?? return false
            let _ = app.client.close_connection(conn) ?? return false
        }
        .Result => { app.total = .Some(duckdb.web.scalar_i64(data) ?? return false) }
        .Failed(message) => { app.error = message.clone() }
        .Done => {}
        _ => { return false }
    }
    true
}
```

The JavaScript host attaches to the compiled Wasm module and drains the queue (from `web/example/sales.js`):

```js
import { attach, loadApplication } from './engine.js'

async function revenue() {
  const app = await loadApplication(new URL('./sales.wasm', import.meta.url))
  const state = app.sales_open()
  if (!state) throw Error('Could not open the Blood app')
  try {
    const host = await attach(app, state)
    try {
      await host.drain()
      const total = app.sales_total(state)
      if (total < 0n) throw Error('Could not calculate sales')
      return total
    } finally {
      await host.close()
    }
  } finally {
    app.sales_close(state)
  }
}
```

Close `host` before dropping the Blood application handle (`sales_close`).

## JavaScript host API (`engine.js`)

### Entry points

| Function | Description |
| --- | --- |
| `loadApplication(url)` | Fetches and instantiates an import-free Wasm `cdylib`, calls optional `__wasm_call_ctors?.()`, and returns exports. Error: `"Could not fetch Blood Wasm (" + status + ")"`. |
| `attach(exports, handle, options = {})` | Binds the Blood module to DuckDB. Requires exports `blood_alloc`, `blood_free`, `duckdb_next`, `duckdb_receive`, and `memory` (`WebAssembly.Memory`), plus a non-zero `bigint` handle (`"Missing Blood export <name>"`, `"Invalid Blood memory or app handle"`). Optional synchronous `onEvent(id, status)` callback (`"onEvent must be a function"`, `"onEvent must be synchronous"`). Rejects `maxBytes` above 16 MiB (`"The Blood bridge supports at most 16 MiB per response"`). Returns `{ version, platform, drain(), close(), terminate() }`. |
| `openEngine(options = {})` | Standalone JS API without Blood. Returns `{ version, platform, connect(), registerFile(name, bytes), readFile(name), dropFile(name), close(), terminate() }`. |

### `openEngine` / `attach` options

| Option | Default | Validation / effect |
| --- | --- | --- |
| `maxBytes` | `16 * 1024 * 1024` (16 MiB) | `openEngine`: integer `1..67,108,864` (`RangeError("maxBytes must be an integer between 1 and 67108864")`). `attach`: rejects values above 16 MiB (does not clamp). |
| `files` | `false` | Boolean. Enables worker-local in-memory file buffers (`allowed_directories = ['files/']`). |
| `extensions` | `[]` | Array containing only `"json"` and/or `"parquet"` (duplicates removed). Must be served signed from the page origin at `extensions/v2.0.1/wasm_eh/`. |
| `remoteFiles` | `{}` | Public HTTPS URLs or private `s3://bucket/key` URIs. See [remote data](remote-data.md). |
| `presignedFiles` | `undefined` | Private HTTPS presigned GET URLs or async URL providers. See [remote data](remote-data.md). |
| `s3` | `undefined` | `{ region, credentials, endpoint? }` for `s3://` entries in `remoteFiles`. See [remote data](remote-data.md). |
| `allowFullReads` | `false` | Boolean. Applies to public remote reads only (can download the entire object if the server ignores `Range`). |

At startup (timeout 60,000 ms, `"DuckDB startup timed out"`), the host verifies `version() == "v2.0.1"` and `PRAGMA platform == "wasm_eh"` (`"Unexpected DuckDB engine: " + version + " / " + platform`). `openEngine` creates the Web Worker and awaits initialization immediately, and `attach` awaits `openEngine`. Only the demo delays calling `attach` until you click Run. Only engines configured with private files load `duckdb-private.worker.js`.

### Host lifecycle and `onEvent` statuses

- Call `host.drain()` after each application event that enqueues commands. Ordinary operations run in submission order with distinct request IDs. Concurrent drains share the active completion promise.
- `drain()` rejects after `close()` with `"DuckDB host closed"`, or on `terminate()` with `"DuckDB host terminated"`.
- `host.close()` completes an active drain and shuts down the worker. `host.terminate()` rejects pending drains immediately and loses all in-memory state. Drop the Blood app handle only after host teardown.
- `onEvent(id, status)` runs synchronously with raw protocol statuses: `0` (success), `1` (failure), `2` (`End`), `3` (`CancelRefused`).

### JS connection and prepared statement API

From `db.connect()`:

| Method | Behavior |
| --- | --- |
| `exec(sql)` | Executes and drains without applying `maxBytes`. |
| `query(sql)` | Materializes Arrow IPC result and enforces `maxBytes`. |
| `stream(sql)` | Returns cursor `{ schema, next(), close() }`. One active stream per connection. |
| `prepare(sql)` | Returns `{ exec(params = []), query(params = []), stream(params = []), close() }`. |
| `insertArrow(name, bytes, create = true)` | Uploads one complete Arrow IPC stream (including end marker). `create = false` appends by position and checks exact column names in table order (`"Arrow append requires matching column names in table order"`). For reordered columns, create a staging table with `insert_arrow`, run `INSERT INTO sales BY NAME SELECT * FROM staging`, and drop the staging table. Host framing validation (`checkStream`) rejects truncated/trailing/malformed streams before the worker without poisoning the connection; only worker errors matching `/Invalid Arrow IPC stream/i` poison it (`"Open a fresh connection after a malformed Arrow stream"`). |
| `cancel()` | Best effort: returns `true` only while a pending unprepared query awaits its schema; returns `false` for prepared or open-result streams. Close an opened stream early to stop reading. |
| `close()` | Idempotent; waits for accepted work. A connection owns its statements and streams and closes them together. Closed connection throws `"DuckDB connection is closed"`; closed statement throws `"DuckDB statement is closed"`. |

Stream concurrency rules:
- Only one stream read may be pending at a time (`"Only one DuckDB stream read may be pending"`).
- Issuing a new statement on the **same** connection as an open stream fails immediately with `"Close the active DuckDB stream first"` before authentication or settlement runs; it does not close that stream.
- A grant change on **another** connection closes streams opened under an earlier grant (`"DuckDB stream was closed because private file access changed"`). See [remote data](remote-data.md).

## Blood client API (`duckdb.web`)

| Group | Methods / types |
| --- | --- |
| Client | `Client.new()`, `pending() -> u64`, `reset()` (drops queued frames, queued bytes, and all in-flight replies, keeping last request ID high so old IDs cannot be reused; use only after host teardown when discarding an old host and its handles). |
| Wire | `Client.write_request(mut c, mut out: [u8]) -> u32` (`0` when empty, else required byte size; leaves short slice untouched), `Client.complete(mut c, id, status, resource, data) -> Event fails { Error }`. |
| `Param` | `Null`, `Bool`, `Int(i64)`, `Double(f64)`, `Text(str)`. |
| `Outcome` | `Connected(conn)`, `Prepared(stmt)`, `Opened(stream)`, `Result`, `Batch`, `File`, `Done`, `End`, `Cancelled`, `CancelRefused`, `Failed(str)`. |
| `Error` | `QueueFull`, `IdExhausted`, `HeaderTooLarge`, `DataTooLarge`, `InvalidText`, `InvalidFileName`, `UnsafeInteger`, `InvalidDouble`, `InvalidArrow`, `InvalidScalar`, `UnknownRequest`, `InvalidResponse`. |
| Arrow helpers | `reader(ipc: [u8]) -> arrow.StreamReader`, `scalar_i64(ipc) -> i64` (1×1 non-null `Int64`, no extension metadata), `scalar_bigint(ipc) -> std.bigint.BigInt` (8–64-bit ints and 16-byte `arrow.opaque` DuckDB `hugeint`/`uhugeint`). |

Every submit method returns a `Request` or a local `duckdb.web.Error`. Handle `.Failed(message)` in `duckdb_receive` for SQL, I/O, and host errors; a successfully drained queue can contain failed commands. Returning `false` from `duckdb_receive` signals a broken protocol and stops the host (`"Blood refused completion for request <id>"`).

| Submit in Blood | Expected outcome |
| --- | --- |
| `connect()` | `.Connected(conn)` |
| `query(conn, sql)`, `execute(stmt, params)` | `.Result` with a complete Arrow IPC stream |
| `exec(conn, sql)`, `exec_prepared(stmt, params)`, `begin(conn)`, `commit(conn)`, `rollback(conn)` | `.Done`. Use these when returned records can be discarded |
| `prepare(conn, sql)` | `.Prepared(stmt)` |
| `stream(conn, sql)`, `stream_prepared(stmt, params)` | `.Opened(cursor)` with the schema |
| `next(cursor)` | `.Batch` with one independently readable IPC stream or `.End` |
| `cancel(conn)` | `.Cancelled` or `.CancelRefused`. The original query still gets a completion |
| `insert_arrow(conn, name, ipc, create)` | `.Done`. Pass `true` to create or `false` to append |
| `register_file(name, bytes)`, `drop_file(name)`, `read_file(name)` | `.Done` for writes and drops, `.File` with bytes for reads |
| `close_stream(cursor)`, `close_statement(stmt)`, `close_connection(conn)` | `.Done` |

**Result buffer lifetime and Arrow reading.** Each completion buffer is borrowed only for the duration of `duckdb_receive`. Decode it there or copy it into Blood-owned memory. Use `duckdb.web.scalar_i64(data)` for one non-null `BIGINT`, `scalar_bigint(data)` for signed/unsigned integers through 128 bits (including `sum(BIGINT)`), or `duckdb.web.reader(data)` to get an Arrow stream reader. Use `next_layout(data)` and `primitive_view` for borrowed flat columns or `next_batch(data)` for owned batches (including lists, structs, and dictionaries). Blood 0.0.23's Arrow reader cannot decode `MAP`, `UNION`, or `INTERVAL` fields; use `map_entries`, select specific fields, cast to `VARCHAR`, or retain the raw IPC. Run `blood pkg add arrow` in your app if you name the `arrow` namespace directly. Results cross into Blood memory as binary IPC with no per-row JavaScript conversion.

**Writes and delivery failures.** Prefer `exec` or `exec_prepared` when you can discard results. A failure to deliver a large `RETURNING` result from `query`, `execute`, or `next` can occur after a write has already committed. Never assume rollback or retry blindly. When you need to verify results before committing, start an explicit transaction and roll it back on failure.

Parameters sent to JS must be `null`, booleans, valid strings without NUL, or exact representable JSON numbers (finite, not `-0`, integers within `±9,007,199,254,740,991`, safe decimals with scale `1..22`). For wider numbers, bind exact numeric text and cast in SQL (`?::DOUBLE`, `?::BIGINT`).

Wire protocol frame format: 4-byte little-endian header length + UTF-8 JSON header (`{id, op, target, sql, params, name, create}`) + optional binary payload (`DATA` allowed only for `insert_arrow` and `register_file`). Failed SQL operations leave later queued work eligible; roll back explicitly when needed.

## In-memory files and extensions

- Enable `files: true` to use `registerFile(name, bytes)`, `readFile(name)`, and `dropFile(name)`. Files are worker-local and non-persistent (OPFS is disabled).
- File names must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/` (no leading dot, slash, backslash, URL, or NUL; max 255 bytes). SQL references them as `files/<name>`.
- File operations fail if any connection has an open stream (`"Close active DuckDB streams before accessing files"`).
- To overwrite an output buffer with `COPY`, pre-register the file name and pass `USE_TMP_FILE false` (for example `COPY (SELECT * FROM read_json_auto('files/orders.json')) TO 'files/result.parquet' (FORMAT PARQUET, USE_TMP_FILE false)`).
- Only signed `json` and `parquet` extensions are supported (`extensions: ['json', 'parquet']`), served from the page origin at `extensions/v2.0.1/wasm_eh/`. `allowUnsignedExtensions`, `allow_community_extensions`, `autoload_known_extensions`, and `autoinstall_known_extensions` are all disabled.

## Next

- [Remote data (public and private S3)](remote-data.md)
- [Deployment, CSP, and limits](deployment.md)
- [Errors and troubleshooting](errors.md)
- [Platform support](platforms.md)
- [Web source and maintainer guide](../web/README.md)
