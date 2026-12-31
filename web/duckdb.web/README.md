# duckdb.web

> [!WARNING]
> **Experimental and pre-1.0 — do not use in production.** Built for Blood 0.0.28 and the DuckDB-Wasm 2.0.1 engine in `@duckdb/duckdb-wasm@1.33.1-dev136.0`. Pin the package and serve the matching runtime files together.

Run SQL in a browser worker and read Arrow results from Blood. Use `sales_web` for a single query, `files_web` for CSV or `stream_web` for Parquet.

```sh
blood new --lib sales_web
cd sales_web
blood toolchain use 0.0.28
blood --version
blood pkg add github:crazy-treyn/bloody-duck@v0.2.2 --path web/duckdb.web
curl -fsSL https://github.com/crazy-treyn/bloody-duck/releases/download/v0.2.2/bloody-duck-0.2.2-browser.zip -o browser.zip
unzip -q browser.zip -d site
```

Serve `site/` over HTTPS or localhost. The pages are ready to run.

| Open | Try | Starter source in this repo |
| --- | --- | --- |
| `/sales.html` | Get `Revenue: 750 cents` from a single query | `web/example/app.blood` |
| `/files.html` | Choose **Run sample** or a local `department,cents` CSV up to 16 MiB | `web/files/app.blood` |
| `/stream.html` | Average 1.2 million sample readings or stream a local Parquet file up to 64 MiB | `web/stream/app.blood` |
| `/` | Stream Arrow batches or read a public Parquet file from S3 | `web/demo/app.blood` |

To change the query, [build a starter from source](../../docs/browser.md) ([GitHub](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/docs/browser.md)).

## Build a custom Wasm module

- Add exported symbol patterns to `package.blood` (no `--allow-ffi` on the `duckdb.web` dependency and `caps: []`):
  `ffi: Ffi { symbols: ["<prefix>_*", "duckdb_next", "duckdb_receive"] }`.
- Store per-instance state (holding `duckdb.web.Client`) behind an opaque `u64` handle with `std.hot.box_new`, `std.hot.try_box_take`, `std.hot.box_put`, and `std.hot.try_box_drop`.
- Export the two bridge entry points expected by `engine.js`:
  - `@export("duckdb_next") pub fn next(handle: u64, mut out: [u8]) -> u32` calling `client.write_request(mut out)`
  - `@export("duckdb_receive") pub fn receive(handle: u64, id: u32, status: u32, resource: u32, data: [u8]) -> bool` calling `client.complete(id, status, resource, data)`
- Build with `blood build <pkg> --target wasm32-unknown-unknown --emit cdylib --release -o site/<app>.wasm` (compiled modules have zero Wasm imports).
- In JS, import `loadApplication` and `attach` from `./engine.js`, passing `{ files: true, extensions: ['json', 'parquet'], maxUploadBytes }` as needed, then call `await host.drain()` after queueing work.

See the [web workspace](https://github.com/crazy-treyn/bloody-duck/tree/master/web), [sales starter](https://github.com/crazy-treyn/bloody-duck/blob/v0.2.2/web/example/app.blood), and [client source](src/).

[Private S3 reads](https://github.com/crazy-treyn/bloody-duck/tree/master/web#read-a-private-s3-object-experimental) are experimental. Give `attach` or `openEngine` a short-lived GET URL in `presignedFiles`, or an `s3://` object in `remoteFiles` with its region and temporary credential provider in `s3`. Query `read_parquet('remote/sales.parquet')`. Only private reads load `duckdb-private.worker.js`. Scope access to individual keys and configure bucket CORS and the worker's `connect-src` policy. Never embed permanent credentials in a browser app. When a private grant changes, a new statement that starts on another connection of the same engine closes streams opened under the earlier grant; their pending and later `next` calls reject. Call `close()` on such a stream and run a new query. A new statement issued on the same connection as an open stream is rejected with `Close the active DuckDB stream first` before authentication or settlement runs; it does not close that stream, so close it explicitly first. A failed renewal rejects the statement with a sanitized error.
