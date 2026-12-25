# Offline JSON and Parquet

The DuckDB-Wasm base bundle in [1.33.1-dev136.0](https://registry.npmjs.org/@duckdb/duckdb-wasm/1.33.1-dev136.0) reports `v2.0.1` and `wasm_eh` from `version()` and `PRAGMA platform`. It does not include JSON or Parquet. Keep the extension directory name aligned with the runtime platform even when the engine filename says `base`.

```js
import { openEngine } from './engine.js'

const db = await openEngine({ extensions: ['json', 'parquet'], files: true })
try {
  const conn = await db.connect()
  try {
    const data = new TextEncoder().encode('[{"cents":250},{"cents":500}]')
    await db.registerFile('sales.json', data)
    await db.registerFile('sales.parquet', new Uint8Array(1))
    await conn.query(`
      COPY (SELECT cents FROM read_json_auto('files/sales.json'))
      TO 'files/sales.parquet' (FORMAT PARQUET, USE_TMP_FILE false)`)
    const parquet = await db.readFile('sales.parquet')
    const ipc = await conn.query("SELECT sum(cents)::BIGINT FROM read_parquet('files/sales.parquet')")
    console.log(parquet.byteLength, ipc.byteLength)
  } finally {
    await conn.close()
  }
} finally {
  await db.close()
}
```

The default extension list is empty. Enable only the formats you need. The worker loads the requested signed extensions during engine startup. Serve them on the page origin alongside the engine, under `extensions/v2.0.1/wasm_eh/`, with HTTP status 200. Use a worker content security policy that restricts network requests to trusted resources. Cache the assets in advance to serve them when the origin is offline.

The optional `files: true` grant exposes a `files/` directory to SQL. Register simple names without that prefix in JavaScript, then use the prefixed path from SQL. Register an output buffer in advance and pass `USE_TMP_FILE false` so DuckDB writes directly into that buffer. Replacing a registered file through a temporary-file rename can leave its old contents visible. Keep SQL and input data trusted. The host disables external access and extension autoloading, but does not sandbox arbitrary SQL.

## Rebuilding the assets

[fetch.mjs](fetch.mjs) is a maintainer build step. It accepts unmodified, decompressed artifacts under `web/extensions/assets/v2.0.1/wasm_eh/` (relative to `fetch.mjs`; excluded by `.gitignore`) or retrieves missing files from the official repository over HTTPS. It verifies the SHA-256 digest of each WebAssembly file before writing it to the site. DuckDB separately checks metadata and signatures when loading them. See [DuckDB-Wasm extension loading](https://duckdb.org/docs/2.0/clients/wasm/extensions) and the [pinned provider source](https://github.com/duckdb/duckdb-wasm/blob/d30fb3ae0e99ccbb86d4da22876110580a44d10d/lib/src/extension_provider.cc).

| Official file | Bytes | SHA-256 |
| --- | ---: | --- |
| [JSON](https://extensions.duckdb.org/v2.0.1/wasm_eh/json.duckdb_extension.wasm) | 1,039,832 | `01a1b18983a3515e606863c8cf284ec9ee988e7a7f578dbd1ef9c83c5b096389` |
| [Parquet](https://extensions.duckdb.org/v2.0.1/wasm_eh/parquet.duckdb_extension.wasm) | 3,332,851 | `fa88a43aa7366f3ac3b6d0ea6b3a0292c8da45b06070aabcd56da1233078ebcf` |

The [JSON](https://github.com/duckdb/duckdb/tree/v2.0.1/extension/json) and [Parquet](https://github.com/duckdb/duckdb/tree/v2.0.1/extension/parquet) core extensions are part of [DuckDB 2.0.1](https://github.com/duckdb/duckdb/blob/v2.0.1/LICENSE). Ship its MIT license and DuckDB third-party notices with the browser distribution. Those notices cover bundled dependencies including yyjson, Thrift, Parquet, Snappy, LZ4, Brotli and Zstandard.
