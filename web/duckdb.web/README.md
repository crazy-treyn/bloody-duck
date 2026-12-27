# duckdb.web

> [!WARNING]
> Experimental and pre-1.0. Built for Blood 0.0.25 and the DuckDB-Wasm 2.0.1 engine in `@duckdb/duckdb-wasm@1.33.1-dev136.0`. Pin the package and serve the matching runtime files together.

Run SQL in a browser worker and read Arrow results from Blood. Use `sales_web` for a single query, `files_web` for CSV or `stream_web` for Parquet.

```sh
blood new --lib sales_web
cd sales_web
blood toolchain use 0.0.25
blood --version
blood pkg add github:crazy-treyn/bloody-duck@v0.1.0 --path web/duckdb.web
curl -fsSL https://github.com/crazy-treyn/bloody-duck/releases/download/v0.1.0/bloody-duck-0.1.0-browser.zip -o browser.zip
unzip -q browser.zip -d site
```

Serve `site/` over HTTPS or localhost. The pages are ready to run.

| Open | Try | Starter source in this repo |
| --- | --- | --- |
| `/sales.html` | Get `Revenue: 750 cents` from a single query | `web/example/app.blood` |
| `/files.html` | Choose **Run sample** or a local `department,cents` CSV up to 16 MiB | `web/files/app.blood` |
| `/stream.html` | Average 1.2 million sample readings or stream a local Parquet file up to 64 MiB | `web/stream/app.blood` |
| `/` | Stream Arrow batches or read a public Parquet file from S3 | `web/demo/app.blood` |

To change the query, [build a starter from source](../../docs/browser.md).

See the [web workspace](https://github.com/crazy-treyn/bloody-duck/tree/master/web) and [client source](src/).

[Private S3 reads](https://github.com/crazy-treyn/bloody-duck/tree/master/web#read-a-private-s3-object-experimental) are experimental. Give `attach` or `openEngine` a short-lived GET URL in `presignedFiles`, or an `s3://` object in `remoteFiles` with its region and temporary credential provider in `s3`. Query `read_parquet('remote/sales.parquet')`. Only private reads load `duckdb-private.worker.js`. Scope access to individual keys and configure bucket CORS and the worker's `connect-src` policy. Never embed permanent credentials in a browser app. When a private grant changes, a new statement that starts on another connection of the same engine closes streams opened under the earlier grant; their pending and later `next` calls reject. Call `close()` on such a stream and run a new query. A new statement issued on the same connection as an open stream is rejected with `Close the active DuckDB stream first` before authentication or settlement runs; it does not close that stream, so close it explicitly first. A failed renewal rejects the statement with a sanitized error.
