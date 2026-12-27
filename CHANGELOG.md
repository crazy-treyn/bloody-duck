# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.2] - 2026-12-27

### Changed

- Automatically register the statically linked native `json` and `parquet` extensions alongside `core_functions` when the first database opens (including `duckdb.sql.Memory` and `duckdb.sql.Open`), matching shared-library behavior and reporting extension-specific startup diagnostics.
- Document custom browser Wasm module wiring (`ffi` exports, `duckdb_next`/`duckdb_receive`, `std.hot.box_*` handles, and `engine.js` options) directly in `web/duckdb.web/README.md`.

### Removed

- Removed `duckdb.enable_json()` and `duckdb.enable_parquet()` (no longer needed now that both extensions register automatically on native).

## [0.1.1] - 2026-12-27

### Changed

- Pin the native and browser packages, lockfiles, CI workflows, and documentation to Blood 0.0.25 (DuckDB remains at 2.0.1).

## [0.1.0] - 2026-12-26

First experimental release targeting Blood 0.0.24 and DuckDB 2.0.1. Single `master` source repository (zero binaries in Git) with `v0.1.0` GitHub Release assets for the browser Wasm bundle and Windows `/MD` static libraries; Linux and macOS fetch official DuckDB static releases directly.

### Added

- Native DuckDB 2.0.1 engine embedded in executables for Linux x86-64, macOS arm64 and Windows x64.
- `duckdb.arrow` and `duckdb.sql` adapters.
- Typed sales CLI with date filters and DuckDB diagnostics.
- Borrowed Arrow column aggregates, checked visitors, null counts and owned dictionary keys and labels.
- Standalone tests in every starter, with native and browser guides under `docs/`.
- Browser Parquet starter that streams Arrow batches to Blood and aggregates nullable temperatures.
- Browser `duckdb.web.bool_view` reads nullable SQL booleans from DuckDB's `arrow.bool8` columns and packed Arrow booleans.
- Browser CSV starter with grouped totals and local file handling. The JavaScript host can register larger inputs directly with an explicit upload limit.
- Browser Wasm engine with Arrow results, plus bundled JSON and Parquet extensions.
- Public HTTPS and S3 reads.
- Experimental private S3 reads through presigned GET links and temporary credentials.
- Grant renewal for private files.
- Streams closed when a private grant changes.
- Parallel queries: `fork`, `all` and `par_map` can borrow a `Database`, with one `Connection` per task.
- `duckdb.Pool` for sharing a database between tasks with a connection limit, a timeout and shutdown.
- `Error.is_conflict` for deciding when to retry a transaction, and the `CLOSED`, `POOL_TIMEOUT` and `CANCELLED` codes.

### Changed

- Renamed the project to Bloody Duck. Use `github:crazy-treyn/bloody-duck` for new installs and `$bloody-duck` for the agent skill. The Blood package names and namespaces are unchanged.
- Pin the native and browser packages to Blood 0.0.24. DuckDB remains at 2.0.1.
- `ArrowStream.with_buffers` and `duckdb.arrow.ColumnView.visit` callbacks must return an owned value (`from {}`). Blood 0.0.23 rejects the previous `from { body }` contract across the native callback.
- `Control` is a copyable reference that never keeps a database file open. Remove calls to `Control.close` and write `conn.control()?`. `interrupt` returns `false` and `progress` returns `.None` once the session has ended.
- `Statement`, `Cursor`, `ColumnBatch` and `ArrowStream` can no longer move to another thread.

### Fixed

- A `SET` could still be running when the next call used its connection. Only a `SELECT` still streams. `scan` and `arrow_stream` now run any other statement to its end before returning, and report its errors themselves. Closing the result of `INSERT ... RETURNING` unread no longer rolls the insert back. A `SELECT` with a writing CTE still streams, and still loses its write if you stop early.
- A manual `COMMIT` of an aborted transaction reported success although DuckDB had rolled it back. It now fails.
- An interrupt that hit `BEGIN`, `COMMIT` or `ROLLBACK` could leave the connection unusable, or report a failure after the commit took effect. `exec`, `exec_script` and `tx` now always finish these statements.
