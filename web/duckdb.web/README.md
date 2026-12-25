# duckdb.web

> [!WARNING]
> Experimental and pre-1.0. Built for Blood 0.0.22 and the DuckDB-Wasm 2.0.1 engine in `@duckdb/duckdb-wasm@1.33.1-dev136.0`. Pin the package and serve the matching runtime files together.

Run SQL in a browser worker and read Arrow IPC in Blood. Install in the package that builds your Wasm application.

```sh
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/wasm32 --path duckdb.web
blood pkg info duckdb.web --json
```

Open the reported `cache_path`. The **browser/** folder in the distribution is a complete static site with both a working demo and a small `sales.html` example. Copy it to your static host. Serve `.wasm` as `application/wasm`, using HTTPS or localhost. The demo reads a public Parquet object only when you run **Amazon S3**, and needs no installer, JavaScript package manager, CDN, AWS key or database server.

[Private S3 reads](https://github.com/crazy-treyn/duckdb-blood/tree/master/web#read-a-private-s3-object-experimental) are experimental. Give `attach` or `openEngine` a short-lived GET URL in `presignedFiles`, or an `s3://` object in `remoteFiles` with its region and temporary credential provider in `s3`. Query `read_parquet('remote/sales.parquet')`. Only private reads load `duckdb-private.worker.js`. Scope access to individual keys and configure bucket CORS and the worker's `connect-src` policy. Never embed permanent credentials in a browser app. When a private grant changes, a new statement that starts on another connection of the same engine closes streams opened under the earlier grant; their pending and later `next` calls reject. Call `close()` on such a stream and run a new query. A new statement issued on the same connection as an open stream is rejected with `Close the active DuckDB stream first` before authentication or settlement runs; it does not close that stream, so close it explicitly first. A failed renewal rejects the statement with a sanitized error.

To replace the sample with your own app, start with `blood new --lib sales_web` and `cd sales_web`, then add the package as above. Replace `lib.blood` with `starter/app.blood` from the installed package. Keep the dependency that `blood pkg add` wrote and include `ffi: Ffi { symbols: ["sales_*", "duckdb_next", "duckdb_receive"] }` in your **app** manifest for its exports. Use Blood with Clang's WebAssembly target and `wasm-ld` available. Build into your own copy of the site.

```sh
blood build sales_web --target wasm32-unknown-unknown --emit cdylib --release -o site/sales.wasm
```

Open `/sales.html`. The expected output is `Revenue: 750 cents`. Keep `engine.js`, `duckdb-base.wasm`, `duckdb-browser-base.worker.js`, `duckdb-private.worker.js`, `NOTICE.txt` and any requested `extensions/` beside your own app. See the [browser guide](https://github.com/crazy-treyn/duckdb-blood/tree/master/web) for the full example, asynchronous API, deployment policy, S3, tests and limitations. The source checkout has the [client code](src/) and builds these assets separately.
