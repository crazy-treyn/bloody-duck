# Bloody Duck in a browser

> [!WARNING]
> Experimental. This package targets Blood 0.0.24 and the DuckDB-Wasm 2.0.1 engine in `@duckdb/duckdb-wasm@1.33.1-dev136.0`. The host uses version-specific worker methods. Keep the client, engine, workers and extensions at one revision.

The [Blood application](demo/app.blood) runs in the page, writes SQL requests and reads Arrow data. A small [JavaScript module](host/bridge.mjs) connects it to DuckDB-Wasm inside a dedicated Web Worker.

For full reference documentation, see:
- [Browser guide and API reference](../docs/browser.md) — `loadApplication`, `attach`, `openEngine`, Blood client API, parameters, Arrow helpers, files, extensions
- [Remote data (public and private S3)](../docs/remote-data.md) — validation rules, probes, renewal, CORS, security
- [Deployment, CSP, and limits](../docs/deployment.md) — served files, MIME types, CSP, byte/timeout limits, `NOTICE.txt`

## Try it

Use `sales_web` for a single query, `files_web` for CSV or `stream_web` for Parquet.

```sh
blood new --lib sales_web
cd sales_web
blood toolchain use 0.0.24
blood --version
blood pkg add github:crazy-treyn/bloody-duck --branch pkg/wasm32 --path duckdb.web
blood pkg info duckdb.web --json
```

Serve `browser/` inside the reported `cache_path` over HTTPS or localhost. The pages are ready to run.

| Open | Try | Blood source under `cache_path` |
| --- | --- | --- |
| `/sales.html` | Get `Revenue: 750 cents` from a single query | `starter/app.blood` |
| `/files.html` | Choose **Run sample** or a local `department,cents` CSV up to 16 MiB | `starter/files.blood` |
| `/stream.html` | Average 1.2 million sample readings or stream a local Parquet file up to 64 MiB | `starter/stream.blood` |
| `/` | Stream Arrow batches or read a public Parquet file from S3 | See the web workspace |

To change the query, [build a starter from source](../docs/browser.md). The installed `docs/` directory includes `browser.md` for the build and API, `deployment.md` for the runtime files to ship, and guides to remote data, errors and supported platforms. Keep the installed cache read-only.

## Build your app

The [sales example](example/app.blood) shows a scalar query. The [file example](files/app.blood) reads Arrow columns, handles errors and accepts another file after a failed upload. The [streaming example](stream/app.blood) processes local Parquet a batch at a time. See the matching hosts in [sales.js](example/sales.js), [files.js](files/files.js) and [stream.js](stream/stream.js).

## Query a public S3 object

Enable `extensions: ['parquet']` and map a simple alias in `remoteFiles` to a public HTTPS object URL, then query `read_parquet('remote/<alias>')` from Blood. See [demo/demo.js](demo/demo.js) and [public remote files](../docs/remote-data.md#public-remote-files).

In the [live test](checks/remote.mjs) on 24 December 2026, Chromium, Firefox and WebKit each verified HTTP byte ranges on a cold run:

| Public object | Checked values | GET payload |
| --- | --- | --- |
| [Traffic Parquet](https://duckdb-wasm-test.s3.amazonaws.com/1e5.parquet) | 100,000 rows, 189,055 vehicles | 5 range reads, 123,087 of 4,432,079 bytes (2.78%) |
| [Hyparquet rabbit breeds](https://hyperparam-public.s3.amazonaws.com/bunnies.parquet) | 21 rows, sum of `Lifespan` 161 | 1 range read, all 2,147 bytes |

Public reads require HTTPS CORS for the page origin, `HEAD`/`GET`, single byte ranges, readable `Content-Length` and direct responses without redirects. `allowFullReads` applies only to public files. Call `host.terminate()` if a synchronous HTTP request stalls the worker.

## Read a private S3 object (experimental)

Use either `presignedFiles` (short-lived presigned GET URL or async provider returning `{ url, expiration }` where `expiration` is a finite future JavaScript `Date`; convert ISO strings with `new Date(...)`) or `remoteFiles` with `s3://bucket/key` URIs and `s3: { region, credentials, endpoint? }`. Query `read_parquet('remote/<alias>')`.

Only engines configured with private files load `duckdb-private.worker.js`. For full URL, region, bucket, key, endpoint, credential, HEAD/GET probe and renewal rules, see [remote data](../docs/remote-data.md#private-s3-files-experimental). Provider preparation and publication have a fixed `5,000` ms timeout and return generic errors (`'Private file authentication failed'` or `'Private file authentication timed out'`) without exposing provider causes; a later call can retry after failure.

For presigned GETs, configure bucket CORS for your exact origin (`GET`, `Range`, expose `Content-Range`). For temporary credentials, also allow `HEAD`, `Authorization`, `x-amz-date`, `x-amz-content-sha256` and `x-amz-security-token`.

Automated CI never exercises private Amazon S3 credentials or STS automatically. When manually dispatched with `live`, CI exercises public Amazon S3 objects (`duckdb-wasm-test.s3.amazonaws.com` and `hyperparam-public.s3.amazonaws.com`); PR and push runs skip that step. The [maintainer checks](../RELEASING.md#private-s3-checks) also cover a local S3-compatible store and presigned links on Cloudflare R2.

### Streams and grant changes

When a private grant changes, a new statement that starts on **another** connection of the same engine closes streams opened under an earlier grant; their pending and later `next` calls reject with:

```text
DuckDB stream was closed because private file access changed
```

Call `close()` on such a stream and run a new query. A new statement issued on the **same** connection as an open stream is rejected with `Close the active DuckDB stream first` before authentication or settlement runs; it does not close that stream, so close it explicitly first.

## API and ownership

See [browser guide](../docs/browser.md) for the complete JS host and Blood client API tables, parameter rules, Arrow IPC helpers, local file buffers, and signed extensions.

For local inputs above 16 MiB, use [`maxUploadBytes` with `host.registerFile`](../docs/browser.md#larger-local-files) up to 64 MiB.

`maxBytes` defaults to 16 MiB (`openEngine` accepts `1..67,108,864`, while `attach` caps at `16,777,216` / 16 MiB). The JSON request header limit is 1 MiB (`1,048,576` bytes, excluding the 4-byte frame length). See [deployment limits](../docs/deployment.md#browser-limits) for the full table.

Source files: [client.blood](duckdb.web/src/client.blood), [types.blood](duckdb.web/src/types.blood), [fixture/app.blood](fixture/app.blood), [extensions/README.md](extensions/README.md).

## Deploy

Serve `engine.js`, `duckdb-browser-base.worker.js`, `duckdb-private.worker.js`, `duckdb-base.wasm`, `NOTICE.txt`, and any requested `extensions/v2.0.1/wasm_eh/` files together on the same origin over HTTPS or `localhost`, with `.wasm` as `application/wasm`, `.js` as `text/javascript`, and CSP on both page and worker scripts. See [deployment, CSP, and limits](../docs/deployment.md) and [SECURITY.md](../SECURITY.md).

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
