# Browser component notices

The browser build (`web/host/build.mjs`) concatenates the client `LICENSE`,
the DuckDB `LICENSE`, the DuckDB third-party notices, the Blood license and
notices, and `web/notices/{README.md,JavaScript.txt,WebAssembly.txt}` into a
single `NOTICE.txt`. The release `bloody-duck-0.1.2-browser.zip` ships that file as
`NOTICE.txt` at the root of the archive; keep it with the browser assets. The two
source files below collect upstream texts with section headings and normalized
line endings and trailing whitespace.

## JavaScript

The host bundles the browser API from
[@duckdb/duckdb-wasm 1.33.1-dev136.0](https://registry.npmjs.org/@duckdb/duckdb-wasm/1.33.1-dev136.0),
Apache Arrow JS 17.0.0, FlatBuffers 24.12.23 and tslib 2.9.1.
The browser API includes the `web-worker` browser shim.

The private S3 worker bundles the package's blocking browser bindings
(`dist/duckdb-browser-blocking.mjs`) with Arrow JS and js-sha256 0.11.1 under
the same licenses listed below. It also exposes the upstream S3 signing helpers
by serving the unmodified `../src/utils/s3_helper.ts` and its
`../../js-sha256/src/sha256.js` dependency from the exact package's
`dist/duckdb-browser-blocking.mjs.map` `sourcesContent`; these files are not
exported by the package's public API. The build pins the SHA-256 of
`duckdb-browser-blocking.mjs` and both embedded sources, and fails closed if the
source map, entries or checksums are missing or change on a DuckDB-Wasm upgrade.
Update those hashes only after reviewing the new upstream sources and notices.

The prebuilt worker comes from the same DuckDB-Wasm package. Its
[upstream build](https://github.com/duckdb/duckdb-wasm/blob/d30fb3ae0e99ccbb86d4da22876110580a44d10d/packages/duckdb-wasm/bundle.mjs)
bundles Arrow JS. The [upstream lockfile](https://github.com/duckdb/duckdb-wasm/blob/d30fb3ae0e99ccbb86d4da22876110580a44d10d/yarn.lock)
pins Arrow JS 17.0.0, FlatBuffers 24.3.25, tslib 2.6.2, js-sha256 0.11.1 and
web-worker 1.2.0. The worker also contains the `ws` browser shim. The
FlatBuffers and tslib license texts match across the host and worker versions.

## WebAssembly

The engine embeds [DuckDB 2.0.1](https://github.com/duckdb/duckdb/tree/8d78114e90a53823803660bf821f6073ac87da8c).
The [DuckDB-Wasm build](https://github.com/duckdb/duckdb-wasm/blob/d30fb3ae0e99ccbb86d4da22876110580a44d10d/lib/CMakeLists.txt)
links [duckdb-nanoarrow](https://github.com/duckdb/duckdb-nanoarrow/tree/8f9b4434ef037c421a95e07d1b955fa41d832daf)
and [RapidJSON](https://github.com/Tencent/rapidjson/tree/973dc9c06dcd3d035ebd039cfb9ea457721ec213).
The Arrow integration uses [Apache nanoarrow and its bundled FlatCC](https://github.com/apache/arrow-nanoarrow/tree/665794510011c07d4a6932b248608c2c02113796).
The runtime notices come from [Emscripten 6.0.9](https://github.com/emscripten-core/emscripten/tree/4e4223852a0835923411059a3929907d7df1232e),
the SDK selected in the [upstream workflow](https://github.com/duckdb/duckdb-wasm/blob/d30fb3ae0e99ccbb86d4da22876110580a44d10d/.github/workflows/main.yml).
