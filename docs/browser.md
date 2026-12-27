# Browser guide and API reference

A guide and reference for running DuckDB inside a browser Web Worker with Blood (`duckdb.web`), Arrow IPC, and the JavaScript host (`engine.js`).

This project is experimental, pre-1.0, and unreleased. It is pinned to Blood 0.0.24 and DuckDB-Wasm 2.0.1 in `@duckdb/duckdb-wasm` `1.33.1-dev136.0`.

To try a prebuilt page, serve the installed `browser/` directory over HTTPS or localhost. To edit the Blood code, use Blood 0.0.24, Clang with the WebAssembly target, and LLD. The browser package needs no `--allow-ffi`. Try the build before installing extra tools. A compiler launcher may supply `wasm-ld` even if your shell cannot find it. If the build reports a missing linker, put LLVM’s `wasm-ld` on `PATH` and retry.

## Install and build

Each starter includes editable Blood source and a working page.

| Library | Source under `cache_path` | Build output | What to check |
| --- | --- | --- | --- |
| `sales_web` | `starter/app.blood` | `site/sales.wasm` | `/sales.html` shows `Revenue: 750 cents` |
| `files_web` | `starter/files.blood` | `site/files.wasm` | `/files.html` groups a local CSV by department |
| `stream_web` | `starter/stream.blood` | `site/stream.wasm` | `/stream.html` streams a local Parquet file and calculates a mean |

On Linux or macOS, start in an empty directory. Choose `starter=sales`, `starter=files` or `starter=stream`. The commands below use Python 3 to read the package location.

```sh
starter=sales
blood new --lib "${starter}_web"
cd "${starter}_web"
blood toolchain use 0.0.24
blood --version
blood pkg add github:crazy-treyn/bloody-duck --branch pkg/wasm32 --path duckdb.web
cache=$(blood pkg info duckdb.web --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["cache_path"])')
```

The installed `browser/` folder is a complete prebuilt site. `index.html` runs the interactive demo. For a fresh starter, work on a **copy**. These commands replace the generated `lib.blood` and remove the prebuilt target and its checksums so a failed build cannot look like success.

```sh
mkdir site
cp -R "$cache/browser/." site/
chmod -R u+rwX site/
rm "site/$starter.wasm" site/SHA256SUMS
source_file=$starter
if [ "$starter" = sales ]; then source_file=app; fi
cp "$cache/starter/$source_file.blood" lib.blood
chmod u+w lib.blood
```

Keep the Git dependency in your app's `package.blood`. Add **one** of these lines inside `Package { … }`. These symbols are Wasm exports. The package needs no `--allow-ffi`.

```text
// sales_web
ffi: Ffi { symbols: ["sales_*", "duckdb_next", "duckdb_receive"] }

// files_web
ffi: Ffi { symbols: ["files_*", "duckdb_next", "duckdb_receive"] }

// stream_web
ffi: Ffi { symbols: ["stream_*", "duckdb_next", "duckdb_receive"] }
```

```sh
blood check
blood test
blood lint
blood build "${starter}_web" --target wasm32-unknown-unknown --emit cdylib --release -o "site/$starter.wasm"
python3 -m http.server 8000 --bind 127.0.0.1 --directory site
```

Open the matching page at `http://127.0.0.1:8000/` followed by `sales.html`, `files.html` or `stream.html`. The starter tests check Blood logic. Run the page too to exercise the worker and DuckDB.

For a custom site, copy [only the runtime files](deployment.md#browser-files-to-serve-together) into a fresh directory. If another account serves the files, give it read and directory traversal access. Leave the package cache alone.

## How Blood and the JS host talk

Blood owns the query state and reads Arrow IPC results. The JS host owns the Web Worker and drives the request queue asynchronously.

Each starter exports `duckdb_next` and `duckdb_receive` alongside its application symbols. The sales starter implements these callbacks in `starter/app.blood`.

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

### Wasm ABI and buffer lifetimes

A Blood `[u8]` parameter takes two JavaScript arguments, a pointer and a byte count. Both use `Number`. Pass `BigInt` for `i64` and `u64`, including handles. Use `Number` for `i32`, `u32`, `f32` and `f64`. A Wasm `bool` result is `0` or `1`.

Check for an empty file before allocating. Call `blood_alloc`, copy the bytes, make the synchronous call and release the buffer with `blood_free` in `finally`. Blood borrows the input for that call. Keep an owned copy if you need it later. Recreate JS views after any Wasm call that can grow memory.

## JavaScript host API (`engine.js`)

### Entry points

| Function | Description |
| --- | --- |
| `loadApplication(url)` | Fetches and instantiates an import-free Wasm `cdylib`, calls optional `__wasm_call_ctors?.()`, and returns exports. Error: `"Could not fetch Blood Wasm (" + status + ")"`. |
| `attach(exports, handle, options = {})` | Binds the Blood module to DuckDB. Requires exports `blood_alloc`, `blood_free`, `duckdb_next`, `duckdb_receive`, and `memory` (`WebAssembly.Memory`), plus a non-zero `bigint` handle (`"Missing Blood export <name>"`, `"Invalid Blood memory or app handle"`). Optional synchronous `onEvent(id, status)` callback (`"onEvent must be a function"`, `"onEvent must be synchronous"`). Rejects `maxBytes` above 16 MiB (`"The Blood bridge supports at most 16 MiB per response"`). Returns `{ version, platform, registerFile(), dropFile(), drain(), close(), terminate() }`. |
| `openEngine(options = {})` | Standalone JS API without Blood. Returns `{ version, platform, connect(), registerFile(name, bytes), readFile(name), dropFile(name), close(), terminate() }`. |

### `openEngine` / `attach` options

| Option | Default | Validation / effect |
| --- | --- | --- |
| `maxBytes` | `16 * 1024 * 1024` (16 MiB) | `openEngine`: integer `1..67,108,864` (`RangeError("maxBytes must be an integer between 1 and 67108864")`). `attach`: rejects values above 16 MiB (does not clamp). |
| `maxUploadBytes` | `maxBytes` | Input limit for `registerFile` only, in bytes from 1 to 67,108,864 (64 MiB). [Register a larger file on the host](#larger-local-files). |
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
| IDs | `Request.id()`, `Connection.id()`, `Statement.id()`, `Stream.id()` return `u32` IDs unique for the client lifetime, including across `reset()`. |
| Wire | `Client.write_request(mut c, mut out: [u8]) -> u32` (`0` when empty, else required byte size; leaves short slice untouched), `Client.complete(mut c, id, status, resource, data) -> Event fails { Error }`. |
| `Param` | `Null`, `Bool`, `Int(i64)`, `Double(f64)`, `Text(str)`. |
| `Outcome` | `Connected(conn)`, `Prepared(stmt)`, `Opened(stream)`, `Result`, `Batch`, `File`, `Done`, `End`, `Cancelled`, `CancelRefused`, `Failed(str)`. |
| `Error` | `QueueFull`, `IdExhausted`, `HeaderTooLarge`, `DataTooLarge`, `InvalidText`, `InvalidFileName`, `UnsafeInteger`, `InvalidDouble`, `InvalidArrow`, `InvalidScalar`, `UnknownRequest`, `InvalidResponse`. |
| Arrow helpers | `reader(ipc: [u8]) -> arrow.StreamReader`, `scalar_i64(ipc) -> i64` (1×1 non-null `Int64`, no extension metadata), `scalar_bigint(ipc) -> std.bigint.BigInt` (8–64-bit ints and 16-byte `arrow.opaque` DuckDB `hugeint`/`uhugeint`). |
| Boolean columns | `is_boolean(field) -> bool` checks the logical type. `bool_view(batch, data, i)?` borrows the column and `get(row)?` returns an `Option<bool>`. |

Every submit method returns a `Request` or a local `duckdb.web.Error`. Handle `.Failed(message)` in `duckdb_receive` for SQL, I/O, and host errors; a successfully drained queue can contain failed commands. Returning `false` from `duckdb_receive` signals a broken protocol and stops the host (`"Blood refused completion for request <id>"`).

When multiple requests can be active, keep the `request.id()` returned on submission and compare it with `id` in `duckdb_receive`. For example, only start the file query after the matching registration returns `.Done`. A cancellation can complete ahead of an earlier request.

| Submit in Blood | Expected outcome |
| --- | --- |
| `connect()` | `.Connected(conn)` |
| `query(conn, sql)`, `execute(stmt, params)` | `.Result` with a complete Arrow IPC stream |
| `exec(conn, sql)`, `exec_prepared(stmt, params)`, `begin(conn)`, `commit(conn)`, `rollback(conn)` | `.Done`. Use these when returned records can be discarded |
| `prepare(conn, sql)` | `.Prepared(stmt)` |
| `stream(conn, sql)`, `stream_prepared(stmt, params)` | `.Opened(cursor)` with the schema |
| `next(cursor)` | `.Batch` with one independently readable IPC stream or `.End`. Both `.End` and `.Failed` retire the cursor automatically |
| `cancel(conn)` | `.Cancelled` or `.CancelRefused`. The original query still gets a completion |
| `insert_arrow(conn, name, ipc, create)` | `.Done`. Pass `true` to create or `false` to append |
| `register_file(name, bytes)`, `drop_file(name)`, `read_file(name)` | `.Done` for writes and drops, `.File` with bytes for reads |
| `close_stream(cursor)` | `.Done`. Use only to stop reading early. A final `.End` or failed `next` has already closed the stream. |
| `close_statement(stmt)`, `close_connection(conn)` | `.Done` |

**Reading a result or batch.** The `data` passed to `duckdb_receive` lasts only for that callback (see [Wasm ABI and buffer lifetimes](#wasm-abi-and-buffer-lifetimes)). Read it there or keep an owned copy. `.Result` can include multiple Arrow batches. Each `.Batch` has its own schema.

1. Open `duckdb.web.reader(data)?` and iterate `reader.next_layout(data)?` until `.None`.
2. Get `batch.binary_view(data, 0)?` for UTF-8 and `batch.primitive_view(data, 1)?` for numbers. Check field types, `byte_width()` and `is_valid(i)` before reading `bytes_at(i)` or `i64_at(i)`. See `consume` in `starter/files.blood` and [changing the result columns](#changing-the-result-columns) for each type and view.
3. For nested or compressed data, or to retain a batch, use `reader.next_batch(data)?` instead. Name the `arrow` namespace directly only after `blood pkg add arrow`. Inferred view methods work with `duckdb.web` alone.

Blood's Arrow reader cannot decode MAP, UNION or INTERVAL. Select the required fields, use `map_entries`, cast to `VARCHAR` or keep the raw IPC.

**Writes and delivery failures.** Prefer `exec` or `exec_prepared` when you can discard results. A failure to deliver a large `RETURNING` result from `query`, `execute`, or `next` can occur after a write has already committed. Never assume rollback or retry blindly. When you need to verify results before committing, start an explicit transaction and roll it back on failure.

Parameters sent to JS must be `null`, booleans, valid strings without NUL, or exact representable JSON numbers (finite, not `-0`, integers within `±9,007,199,254,740,991`, safe decimals with scale `1..22`). For wider numbers, bind exact numeric text and cast in SQL (`?::DOUBLE`, `?::BIGINT`).

Wire protocol frame format: 4-byte little-endian header length + UTF-8 JSON header (`{id, op, target, sql, params, name, create}`) + optional binary payload (`DATA` allowed only for `insert_arrow` and `register_file`). Failed SQL operations leave later queued work eligible; roll back explicitly when needed.

## In-memory files and extensions

Enable `files: true` to register worker-local buffers. Files disappear when the worker closes. SQL uses names like `files/upload.csv`. Blood provides `register_file`, `read_file` and `drop_file`. The standalone `openEngine` provides `registerFile`, `readFile` and `dropFile`.

### Upload recipe (files starter)

Run `/files.html` and choose **Run sample**. The sample returns 950 cents for Books and 975 for Coffee. For your own file use the exact header `department,cents` and signed integer cents. This example accepts up to 16 MiB per CSV.

After creating the app with `files_open()` and attaching the host with `{ files: true }`, pass the bytes from the file picker as follows. See `browser/files.js` for the complete program, including errors, text results and cleanup.

```js
await host.drain() // finish connect
if (!file.size || file.size > 16 * 1024 * 1024) throw Error('Choose a nonempty CSV up to 16 MiB')
const bytes = new Uint8Array(await file.arrayBuffer())
const ptr = app.blood_alloc(bytes.length, 16) >>> 0
if (!ptr) throw Error('Could not allocate a Blood upload buffer')
try {
  new Uint8Array(app.memory.buffer, ptr, bytes.length).set(bytes)
  if (!app.files_upload(state, ptr, bytes.length)) throw Error('Blood rejected the upload')
} finally {
  app.blood_free(ptr, bytes.length)
}
await host.drain() // registration and query
```

In `starter/files.blood` the `.Done` response to registration starts the query. Check `files_error` even when `host.drain()` resolves because SQL failures arrive as `.Failed(message)`.

The page renders the first 200 departments. To filter the whole result, add `WHERE department = ?` before `GROUP BY` in the query. Prepare it with `client.prepare` and supply a `.Text` parameter to `client.execute` when `.Prepared` arrives.

### Changing the result columns

Change the SQL projection first. Match its column order and types in `consume`, update the stored fields and `@export` getters, then read those exports in the page script. For example, changing a `BIGINT` sum to a `DOUBLE` mean changes the JS value from `BigInt` to `Number`.

For a SQL `BOOLEAN`, the bundled DuckDB worker uses [`arrow.bool8`](https://arrow.apache.org/docs/format/CanonicalExtensions.html#bit-boolean), an `Int8` column with an extension tag. Check `duckdb.web.is_boolean(field)` when the schema arrives, including for an empty result. The helper below accepts both this representation and packed Arrow booleans. It rejects ordinary `TINYINT` columns and keeps SQL `NULL` distinct from `false`.

```text
let flags = duckdb.web.bool_view(batch, data, i)?
for row in 0..batch.num_rows() {
    if flags.get(row)? is .Some(flag) {
        present += 1
        if flag { enabled += 1 }
    }
}
```

For other columns check `batch.schema().fields[i].data_type` and `view.is_valid(row)` before reading a value. For primitive views also check `byte_width()`. Each view below takes `(data, i)`. Preserve missing values with `Option<T>` and expose validity separately when a JS getter needs it.

| SQL | Arrow type | Batch view | Read a present value |
| --- | --- | --- | --- |
| `INTEGER` | `.Int32` | `primitive_view`, 4 bytes | `i32_at(row)` |
| `BIGINT` | `.Int64` | `primitive_view`, 8 bytes | `i64_at(row)` |
| `DOUBLE` | `.Float64` | `primitive_view`, 8 bytes | `f64_at(row)` |
| `TIMESTAMP` | `.Timestamp { .. }` | `primitive_view`, 8 bytes | `i64_at(row)` in the unit specified by the schema |
| `VARCHAR` | `.Utf8` or `.LargeUtf8` | `binary_view` | Copy `bytes_at(row)` with `std.bytes.to_str` |

Cast an untyped `NULL` in SQL, for example `NULL::BIGINT`, to obtain a typed nullable column. Use `epoch_ms(observed_at)` for timestamps you want to convert directly into JavaScript dates.

### Larger local files

Open `/stream.html` and choose **Run sample**. The starter creates a Parquet file in the worker with 1,200,000 readings. Blood counts 120,000 missing temperatures and averages the rest to 16.00 °C. For your own file use `observed_at TIMESTAMP` and `temperature_c DOUBLE`. Missing temperatures are excluded from the average. Non-finite readings or an overflowing sum fail the import.

Read `starter/stream.blood` beside `browser/stream.js` to follow one upload.

1. Register the file before the first drain. On `.Connected(conn)`, queue `client.stream(conn, sql)`.
2. On `.Opened(cursor)`, pass `data` to `duckdb.web.reader` to check the schema even for an empty file. Keep the cursor in the app state and call `client.next(cursor)`.
3. On each `.Batch`, read that callback's IPC bytes, update owned totals and request the next batch with the saved cursor.
4. Publish totals only after `.End`. A failed `next` retires the stream too. Discard partial totals and report the error. Use `close_stream` when abandoning a live cursor early, for example after a schema mismatch.

For larger inputs, register bytes directly on the attached JavaScript host. Choose a `maxUploadBytes` limit up to 64 MiB and check the size before allocating. This skips the copy through Blood memory. Each result, stream batch and Blood payload still has a 16 MiB ceiling.

```js
const limit = 32 * 1024 * 1024
if (file.size > limit) throw Error('Choose a file up to 32 MiB')
const host = await attach(app, state, {
  files: true, extensions: ['parquet'], maxUploadBytes: limit,
})
try {
  await host.registerFile('readings.parquet', new Uint8Array(await file.arrayBuffer()))
  // The Blood app queries read_parquet('files/readings.parquet') on connect.
  await host.drain()
  await host.dropFile('readings.parquet')
} finally {
  await host.close()
}
```

Await each registration or removal before another file operation or `drain()`. Close active streams first. Use [range reads](remote-data.md) for larger remote Parquet objects.

### File names and extensions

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
