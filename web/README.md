# DuckDB for Blood in a browser

> [!WARNING]
> Experimental. This package targets Blood 0.0.22 and the DuckDB-Wasm 2.0.1 engine in `@duckdb/duckdb-wasm@1.33.1-dev136.0`. The host uses version-specific worker methods. Keep the client, engine, workers and extensions at one revision.

The [Blood application](demo/app.blood) runs in the page. It writes SQL requests, chooses when to fetch each batch and reads Arrow data. A small [JavaScript module](host/bridge.mjs) connects it to DuckDB-Wasm inside a dedicated Web Worker. The database lives in that worker's memory. All files can live on a static host. Only queries for remote objects need an external data source.

## Try it

In an existing Blood project with Git access to this repository, run the following. For a new app, start with `blood new --lib sales_web` and `cd sales_web`.

```sh
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/wasm32 --path duckdb.web
blood pkg info duckdb.web --json
```

1. Open `cache_path` from the second command. Copy its `browser/` directory to your own `site/` directory. The cache is managed by Blood. Commit your manifest and lockfile.
2. Serve `site/` over HTTPS or localhost with the [headers below](#deploy). The [browser workflow](../.github/workflows/browser.yml) also produces a ZIP of the `duckdb.web/browser/` site. Extract it and serve the extracted directory directly.
3. Open `/`. Try **Local sales** for 750 cents, **Stream 1M rows** for a sum of 500,000,500,000 and **Amazon S3** for a live public Parquet read. The demo starts a fresh worker per run and keeps its public object. Open `/sales.html` for the smallest example.

There is no installer, separate DuckDB download, CDN or build step for the demo. The Blood package uses the built-in `arrow` package and needs no `--allow-ffi`. The native `duckdb`, `duckdb.sql` and `duckdb.arrow` packages are for other targets.

## Build your app

Use a Blood toolchain with Clang's WebAssembly target and `wasm-ld` available. In the new `sales_web` library, replace `lib.blood` with [the starter](example/app.blood), also available as `starter/app.blood` under `cache_path`. Inside `Package { … }` in `package.blood`, keep the Git dependency added above and declare these exports.

```text
ffi: Ffi { symbols: ["sales_*", "duckdb_next", "duckdb_receive"] }
```

Build over the copy of `site/sales.wasm`. Retain the original `SHA256SUMS` only for verifying the unmodified distribution.

```sh
blood build sales_web --target wasm32-unknown-unknown --emit cdylib --release -o site/sales.wasm
```

Reload `/sales.html` to see `Revenue: 750 cents`. The [page](example/sales.html) loads [sales.js](example/sales.js). The essential lifecycle is below.

```js
import { attach, loadApplication } from './engine.js'

const app = await loadApplication(new URL('./sales.wasm', import.meta.url))
const state = app.sales_open()
if (!state) throw Error('Could not open the app')
try {
  const host = await attach(app, state)
  try {
    await host.drain()
    console.log(app.sales_total(state)) // 750n
  } finally {
    await host.close()
  }
} finally {
  app.sales_close(state)
}
```

`loadApplication` loads an import-free Blood Wasm cdylib, initializes its constructors and returns its exports. To integrate a custom loader, pass its initialized Wasm exports directly to `attach`. The application needs access to those exports, including memory and the Blood allocator. A loader that hides the instance requires integration work.

The small app owns its state using `std.hot`. Treat its handle as an opaque JS `bigint`. Keep `duckdb_next` and `duckdb_receive` from the starter. The first writes one queued request. The second calls `client.complete`, handles its outcome and may schedule more work. For example, the connection event can queue a query.

```blood
.Connected(conn) => {
    let _ = app.client.query(conn, "SELECT sum(cents)::BIGINT FROM (VALUES (250), (500)) AS sales(cents)") ?? return false
    let _ = app.client.close_connection(conn) ?? return false
}
.Result => { app.total = .Some(duckdb.web.scalar_i64(data) ?? return false) }
```

For an interactive app, keep the worker and connection alive. Call `host.drain()` after each application event that enqueues commands. It processes dependent commands until the queue empties. Ordinary operations run in submission order. Each request gets a distinct ID. Concurrent drains share the active completion promise. An optional synchronous `onEvent(id, status)` runs after Blood processes each completion.

## Query a public S3 object

Pass the host a name and a public HTTPS object URL. Enable the bundled Parquet extension. This is the [demo configuration](demo/demo.js).

```js
const host = await attach(app, state, {
  extensions: ['parquet'],
  remoteFiles: {
    'traffic.parquet': 'https://duckdb-wasm-test.s3.amazonaws.com/1e5.parquet'
  }
})
```

Issue this SQL from Blood via `client.query(conn, sql)`. The alias starts with `remote/`. Use a simple ASCII name beginning with a letter or digit, followed by letters, digits, dots, hyphens or underscores, up to 255 characters.

```sql
SELECT count(*) AS rows,
       sum("Total Vehicles Involved")::BIGINT AS vehicles
FROM read_parquet('remote/traffic.parquet')
```

The browser requests only the data it needs. In the [live test](checks/remote.mjs) on 24 December 2026, Chromium, Firefox and WebKit each verified the same results and HTTP byte ranges on a cold run.

| Public object | Checked values | GET payload |
| --- | --- | --- |
| [Traffic Parquet](https://duckdb-wasm-test.s3.amazonaws.com/1e5.parquet) | 100,000 rows, 189,055 vehicles | 5 range reads, 123,087 of 4,432,079 bytes (2.78%) |
| [Hyparquet rabbit breeds](https://hyperparam-public.s3.amazonaws.com/bunnies.parquet) | 21 rows, sum of `Lifespan` 161 | 1 range read, all 2,147 bytes |

The test opens each site with no service worker and verifies the size probe, every HTTP 206 response, `Range`, `Content-Range`, lengths and SQL values. It rejects unexpected origins and confirms that an unlisted path fails. The local HTTP server only serves static assets. Neither Parquet file is packaged. Byte counts exclude HTTP headers, code downloads and the bodyless HEAD requests. Small files, different columns, filters or a changed object can yield very different transfer sizes.

- Use HTTPS object URLs that support CORS for the page's origin, HEAD and GET, single byte ranges and a readable `Content-Length`. Configure the bucket for `Range` if required by its CORS policy. Prefer a direct regional URL without redirects. A public object can still block browsers.
- For this public path, use public data and named HTTPS reads only. Private objects use the opt-in [private S3 path](#read-a-private-s3-object-experimental) below. Use aliases only as inputs; a SQL write to a public alias can shadow a file in worker memory.
- The host sets `forceFullHTTPReads: false` and disables full-read fallback by default. Set `allowFullReads: true` only if a full download is acceptable. This option cannot impose a network byte limit. A server might ignore the Range header.
- A synchronous HTTP request can stall the worker. For a hard stop, call `host.terminate()` and discard the database. The demo offers **Stop query** and stops the S3 query after 60 seconds. Real applications should pick their own deadline.

## Read a private S3 object (experimental)

**Start with a presigned GET URL for one file.** Your app can give the browser a link that expires in minutes. If the user needs to read several objects under one IAM policy, use temporary credentials instead. Either way, DuckDB reads the bytes directly from storage. No extra installation is needed.

Use these options with `attach(app, state, options)` or `openEngine(options)`. The [starter](#build-your-app) shows when to drain and close the host. In Blood the same query works with either method.

```sql
SELECT count(*) AS rows
FROM read_parquet('remote/sales.parquet')
```

### Presigned GET

For a single read, pass `presignedFiles: { 'sales.parquet': signedGetUrl }`. A string is used as supplied and never renewed. For a longer session, give the host an async function that obtains a fresh grant from your authenticated application. Here `/api/sales-link` is a route you provide. It returns JSON containing a URL and an ISO 8601 expiry time.

```js
const host = await attach(app, state, {
  extensions: ['parquet'],
  presignedFiles: {
    'sales.parquet': async () => {
      const response = await fetch('/api/sales-link', { cache: 'no-store' })
      if (!response.ok) throw Error('Could not authorize sales data')
      const { url, expiration } = await response.json()
      return { url, expiration: new Date(expiration) }
    }
  }
})
```

Renewals must keep the same HTTPS origin and path. The signature and other query parameters can change. Use a direct link with no redirects. The worker probes the file with `GET` and `Range: bytes=0-0`, so the signer only needs to authorize GET.

### Temporary S3 credentials

Use an authenticated provider such as a Cognito identity or STS role session. The provider must return `accessKeyId`, `secretAccessKey`, `sessionToken` and a future `expiration` as a JavaScript `Date`. Here `getReaderSession` is your application's provider. There is no automatic AWS profile, environment or instance lookup in the browser.

```js
const host = await attach(app, state, {
  extensions: ['parquet'],
  remoteFiles: { 'sales.parquet': 's3://my-bucket/dir/sales.parquet' },
  s3: { region: 'us-east-1', credentials: getReaderSession }
})
```

The worker uses DuckDB-Wasm's S3 signer for a ranged HEAD and subsequent GETs. Set the bucket's region explicitly. Keys must consist of simple path segments using letters, digits, dots, underscores, tildes or hyphens. Empty segments, `.`, `..`, globs, percent escapes and bucket listings are unsupported. For other key names, use a presigned URL.

Normally the worker uses a regional address such as `https://my-bucket.s3.us-east-1.amazonaws.com/dir/sales.parquet`. If any configured bucket contains a dot, all the engine's S3 objects use regional path-style addresses. For an S3-compatible service you can set `s3.endpoint` to a trusted HTTPS origin, such as `https://storage.example.com`. That service receives signed requests and the session token. Use credentials issued for that service and keep endpoint selection under application control.

### Access, renewal and CORS

- Only the named, read-only aliases are registered. Use distinct [file names](#query-a-public-s3-object) across both maps. Keep application SQL trusted. Anyone who can inspect the page can use the grant until it expires. Limit IAM to `s3:GetObject` on the exact keys and any required KMS decryption permission. Never embed permanent keys. Requests and data transfer may incur charges.
- The engine checks providers on open and before subsequent statements, prepared execution and stream reads. It reuses the current grant until renewal is due. Failed renewal stops the operation with a sanitized error and a later call can try again. A request can outlive its grant. The client never automatically replays SQL. Rollback and teardown remain available. See [streams and grant changes](#streams-and-grant-changes) for open streams.
- Treat signed links as bearer credentials. Keep them and credentials out of SQL, logs, telemetry, caches and builds. The host reports provider failures generically. Browsers can still show URLs in network and CORS diagnostics.
- Query immutable objects or presign one specific version. A refresh must keep pointing to the same data. Size checks cannot detect every in-place change.
- Ranged GETs require `206 Partial Content` with readable `Content-Range` and `Content-Length`. A response that ignores the range may still transfer the entire object before the worker rejects it. `allowFullReads` only applies to public files. Use a deadline and `host.terminate()` if a request stalls.
- Allow the page's exact origin in [bucket CORS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ManageCorsUsing.html) and the object in the [worker policy](#deploy). Signing authorizes the read. CORS determines whether the browser can see the response.

For presigned GETs, replace `https://app.example.com` with your app origin in this bucket CORS rule.

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["GET"],
    "AllowedHeaders": ["Range"],
    "ExposeHeaders": ["Content-Range"],
    "MaxAgeSeconds": 300
  }
]
```

For temporary credentials, also allow HEAD and the signing headers.

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": [
      "Range",
      "Authorization",
      "x-amz-date",
      "x-amz-content-sha256",
      "x-amz-security-token"
    ],
    "ExposeHeaders": ["Content-Range"],
    "MaxAgeSeconds": 300
  }
]
```

You can test with an existing object. Ask its owner for a [presigned GET](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html) or a short-lived session scoped to one file, and confirm CORS allows your origin. The [maintainer checks](../RELEASING.md#private-s3-checks) cover both authorization methods against a local S3-compatible store and presigned links on Cloudflare R2. Automated CI does not exercise Amazon S3 itself; the optional manual checker in those instructions can test a real Amazon S3 object with your grant.

### Streams and grant changes

DuckDB caches file bytes under the alias. When a private grant changes, whether renewed, rotated or revoked, the next new statement on **any** connection of the same engine closes streams that were opened under an earlier grant. Their pending and later `next` calls reject with:

```text
DuckDB stream was closed because private file access changed
```

Call `close()` on such a stream; it resolves. Then run a new query to continue. A stream that was fully read or closed before the grant changes is unaffected. A stream on the same connection as the new statement still gets the existing `Close the active DuckDB stream first` error. Public-file and local engines are unchanged.

## API and ownership

Read the [client methods](duckdb.web/src/client.blood), [events and errors](duckdb.web/src/types.blood) and the [end-to-end example](fixture/app.blood). Every submit method returns a `Request` or a local `duckdb.web.Error`. Handle `.Failed(message)` in the completion callback for SQL, I/O and host errors. A successfully drained queue can contain failed commands. Returning `false` from the callback signals a broken protocol and stops the host.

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

**Parameters.** Bind values through `?` placeholders with `.Null`, `.Bool`, `.Int`, `.Double` or `.Text`. The worker binds JSON numbers as DOUBLE. It can round certain decimal tokens, so the bridge rejects ambiguous values, nonfinite numbers, negative zero and integers outside ±9,007,199,254,740,991. For exact parameters use `.Text("9223372036854775807")` with `?::BIGINT` or an appropriate explicit `DECIMAL` or `DOUBLE` cast. The [browser tests](checks/through-blood.mjs) cover both rejection and the text fallback.

**Results.** Each completion buffer is borrowed for the duration of `duckdb_receive`. Decode it there or copy it into Blood-owned memory. `duckdb.web.scalar_i64(data)` reads one non-null BIGINT. `scalar_bigint(data)` supports signed and unsigned integers through 128 bits, including `sum(BIGINT)`. `duckdb.web.reader(data)` returns an Arrow stream reader. Use `next_layout(data)` and `primitive_view` for borrowed flat columns or `next_batch(data)` for owned batches, including lists, structs and dictionaries. Blood 0.0.22's Arrow reader cannot decode MAP, UNION or INTERVAL fields. Use `map_entries`, select specific fields, cast to VARCHAR or retain the raw IPC. Add `blood pkg add arrow` to your app if you name the `arrow` namespace directly. Results cross into Blood memory as binary IPC, with no per-row JavaScript conversion.

**Arrow uploads.** Supply one complete modern IPC stream, including its end marker. Reconnect after a malformed upload. The worker appends by position and can cast values. To prevent accidental column swaps, a direct append checks that field names match the destination exactly, in order. Do not change the table schema concurrently. For other column orders, create a staging table with `insert_arrow` and execute `INSERT INTO sales BY NAME SELECT * FROM staging`, then drop the staging table.

**Writes.** Prefer `exec` or `exec_prepared` when you can discard results. A failure to deliver a large `RETURNING` result from `query`, `execute` or `next` can occur after a write has committed. Never assume rollback or retry blindly. When you need to verify results before committing, start an explicit transaction and roll it back on failure.

**Streaming and limits.** Request each batch explicitly and finish or close the stream before other work on its connection. An end or a failed read releases the stream. The host allows up to 1,024 open resources, 256 outstanding commands and 32 MiB of queued frames. Request headers can use 1 MiB. Each materialized reply, individual stream batch including its schema, file or upload can use 16 MiB. Lower the data limit through `maxBytes`. The limit controls delivery. The worker can allocate larger internal data structures or a large batch before the size is known. Prefer a SQL aggregate when you only need a total.

**Lifetime.** Schedule transaction steps after checking each preceding outcome. Failed operations leave later queued work eligible to run. Roll back explicitly after errors. A connection owns its statements and streams. Close it to release them together. `cancel` is best effort while a pending unprepared query awaits its schema. Close an opened stream to stop early. `host.close()` completes an active drain and shuts down the worker. `host.terminate()` rejects pending drains immediately and loses all in-memory state. Drop the app handle after host teardown. Use `client.reset()` only when discarding an old host and all of its handles.

**Files and extensions.** Enable `files: true` for worker-local buffers. Register `orders.json` and read `files/orders.json` in SQL. Finish streams before file operations. Enable the signed JSON or Parquet extensions explicitly, e.g. `extensions: ['json', 'parquet']`. See [local files](extensions/README.md) for a complete round trip and the `USE_TMP_FILE false` requirement when overwriting registered buffers. Persistent storage, native C callbacks and native SQL adapters are outside this package.

## Deploy

Keep `engine.js`, `duckdb-browser-base.worker.js`, `duckdb-private.worker.js`, `duckdb-base.wasm` and `NOTICE.txt` together with your app. `duckdb-private.worker.js` is fetched only when private files are configured. Retain `extensions/v2.0.1/wasm_eh/` for any requested extensions. Deploy matching versions atomically. The starter and demo pages, scripts and app binaries are optional for a custom site. Serve `.wasm` as `application/wasm` and `.js` as `text/javascript`. Use HTTP on localhost or HTTPS. Opening the files directly via `file://` will fail.

Apply a Content Security Policy to **both the page and worker scripts**. This example permits one public object. Omit its URL for a local-only app. For private reads, use the exact HTTPS object path without any signed query parameters. Restrict `connect-src` to trusted destinations because a browser can follow redirects before the worker sees the final URL. Allow the signing or identity endpoint on the page if needed. This single-threaded build needs neither cross-origin isolation nor `SharedArrayBuffer`.

```text
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; connect-src 'self' https://duckdb-wasm-test.s3.amazonaws.com/1e5.parquet; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'
```

Keep SQL, Arrow inputs, file URLs and the hosting origin trusted. The host disables OPFS, external access except explicit paths, unsigned extensions, automatic extension loading and community extensions. These controls do not make arbitrary SQL safe. The runtime can execute expensive queries and consume browser memory. Errors may include SQL, URLs or data; redact them before collection and never log or persist temporary credentials or signed URLs.

## Measurements and verification

The demo Blood module is about 191 KiB. DuckDB is the largest asset at 32.2 MiB uncompressed, about 8.2 MiB with gzip. The demo fetches the engine and worker on the first query. JSON and Parquet load only when enabled. Serve compressed assets with the correct content encoding and cache versioned files.

The [benchmark](checks/bench.mjs) opens a fresh browser process per implementation, reads all one million BIGINTs in 489 batches and verifies the sum. Measurements below are from Linux x86-64 with local static assets, one initial scan and five subsequent scans. Warm times are medians. Startup includes client initialization, worker creation and connection.

| Engine | Blood startup | First batch, warm | Blood scan, warm | [Official JS](checks/reference.mjs) scan, warm |
| --- | ---: | ---: | ---: | ---: |
| Chromium 161 | 548 ms | 1.4 ms | 40.6 ms | 45.1 ms |
| Firefox 162 | 925 ms | 2 ms | 89 ms | 163 ms |
| WebKit 27.2 | 1,311 ms | 2 ms | 48 ms | 93 ms |

The official client uses Arrow JS arrays and BigInt additions. Blood sums typed views using `arrow.sum_i64_view`. This compares these two end-to-end consumers for one workload. Results vary with browser, hardware and query. The benchmark also prints the first scan, UI timer gaps and sampled Linux process-tree memory where available.

For maintainers, see [release checks](../RELEASING.md#browser-package-and-static-site) for pinned builds, installation, offline tests and the opt-in public and private S3 checks. See [component notices](notices/README.md) for upstream sources.
