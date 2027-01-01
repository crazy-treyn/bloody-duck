# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.3] - 2026-12-31

### Changed

- Pin the native and browser workspaces, lockfiles (`arrow`, `lz4`, `sql`), CI workflows, build/verification scripts, and documentation to Blood 0.0.30 (DuckDB remains at 2.0.1).
- Update `pkg/arrow` and `web/duckdb.web` for Blood 0.0.29/0.0.30 Arrow API changes (`NullBuffer.from_parts`, `NullView.from_parts`, `RecordBatch.new` with `Option<u64>` row count, `StreamReader.new`, `write_batch_dictionaries` `.AllowReplacement` policy and trailing `options`, `write_record_batch_message` trailing `options`, and generic `Array.from_slice` / `Array.from_options` in tests).

## [0.2.2] - 2026-12-31

### Changed

- Pin the native and browser workspaces, lockfiles (`arrow`, `lz4`, `sql`), CI workflows, build/verification scripts, and documentation to Blood 0.0.28 (DuckDB remains at 2.0.1).
- Add `std.Storable` bounds to `ArrowStream.with_buffers`, `duckdb.arrow.ColumnView.visit`, and `duckdb.arrow.ColumnView.try_visit`, and share the pool handle for the nested pool checkout timeout test in `pkg/duckdb/src/pool_tests.blood`.
- Document explicit `blood pkg add arrow` alongside `duckdb.arrow` in `README.md`, `pkg/arrow/README.md`, `docs/adapters.md`, and `SKILL.md` for Blood 0.0.28 direct-dependency checks.

### Fixed

- Update the browser package install check (`web/checks/install.mjs`) to assert Blood 0.0.28, update `scripts/test-ownership.sh` for `std.Storable` `type_argument` rejections on Arrow views, and add explicit `blood pkg add arrow` in `tests/installation.py`.

## [0.2.1] - 2026-12-27

### Added

- Full Windows x64 parity for on-the-fly DuckDB extension `INSTALL`, `LOAD`, and autoloading across both `/MT` source builds and `/MD` consumer builds (bundling `duckdb_loadable_extensions.lib` and `duckdb_httplib.lib` in the 7-library Windows `/MD` release archive and enabling registration on `_WIN32` in `bridge.c`).
- Statically bundled and auto-registered `icu_extension` across Linux x86-64, macOS arm64, and Windows x64, enabling `TimeZone` / `Calendar` settings, `TIMESTAMPTZ` casts, and `icu_sort_key` out of the box with no downloads or autoloading.
- Live end-to-end extension verification (`tests/live_extensions.py`) covering `sqlite_scanner` (with SQLite `ATTACH`), `httpfs`, and `tpch` autoload across Linux, macOS, Windows `/MT`, and Windows `/MD`.
- Dedicated `ErrorKind` variants (`InvalidInput`, `MissingExtension`, `NotImplemented`, `Configuration`) separating DuckDB SQL `error('...')` (`2001`), missing/autoload extension errors (`3005`/`3006`), unimplemented features (`5009`), and configuration errors (`7001`/`7002`) from local driver `Usage` errors (`-2`).

### Changed

- Consolidated all seven DuckDB static archives (`core_functions_extension`, `icu_extension`, `parquet_extension`, `json_extension`, `duckdb_loadable_extensions`, `duckdb_httplib`, `duckdb_static`) into `common.libs` in `pkg/duckdb/package.blood` and versioned macOS/Windows local library cache keys for clean 7-library upgrades.
- Updated `native.yml` to automatically rebuild and test the Windows `/MD` archive when `scripts/build-windows-engine.ps1` changes, and updated `release.yml` to support reusing verified `windows-engine` workflow artifacts while enforcing checksum parity across `README.md`, `SKILL.md`, and `examples/quickstart/README.md`.
- Added explicit `--name` and `--allow-ffi` install commands to `pkg/arrow/README.md` and `pkg/sql-duckdb/README.md`, and documented DuckDB v2 process-wide file-open rules, Blood 0.0.25 `shareable service` `layer` database ownership, and harmless `ld.lld` ICF warnings.

## [0.2.0] - 2026-12-27

### Added

- On-the-fly extension `INSTALL` and `LOAD` support on dynamic-libc Linux and macOS builds via `duckdb_loadable_extensions` and `duckdb_httplib` (`duckdb.loadable_extensions_enabled()` reports availability; static and `-static-pie` Linux binaries safely disable `dlopen`-based extensions via ELF `PT_INTERP` detection).
- Read-only and configured open helpers: `duckdb.open_read_only(path)`, `Pool.open_with`, `Pool.open_read_only`, `Pool.shutdown_and_wait()`, `duckdb.sql.OpenWith`, and `duckdb.sql.OpenReadOnly`.
- Expanded `Config` security and runtime options: `async_threads`, `external_threads`, `autoload_extensions`, `allow_community_extensions`, `allow_unsigned_extensions`, `allow_persistent_secrets`, `extension_directory`, `temp_directory`, `max_temp_directory_size`, `max_execution_time`, typed `allowed_directories` (`LIST(VARCHAR)`), `disabled_filesystems`, and `lock_configuration`.
- Structured error classification (`ErrorKind` / `Error.kind()`), `Cursor.finish()` returning affected row counts, `Connection.exec_script_indexed()` (`ScriptError` with 1-based statement ordinals), `Connection.statement_kind()` (`StatementKind`), `HugeInt.to_exact_text()`, and `Value.to_exact_text()`.
- Catalog/schema-qualified bulk writes (`TableRef`, `Connection.insert_columns_into`, `duckdb.arrow.append_into`) and reusable `ColumnBatch.reset()`.
- Bounded `O(1 batch)` Arrow IPC streaming (`Reader.write_ipc_stream` with `IpcWriteOptions`) and `ARROW_FLAG_NULLABLE` propagation into Arrow schemas.
- Pre-`main()` `x86-64-v3` CPU guards on Linux (`.preinit_array` / `constructor(101)`) and Windows (`.CRT$XIU` CPUID + `XGETBV`) that exit with a diagnostic instead of `SIGILL` on unsupported CPUs.

### Changed

- Tightened default `Config` settings: `autoload_extensions`, `allow_community_extensions`, `allow_unsigned_extensions`, and `allow_persistent_secrets` now default to `false`, and `async_threads` is bounded by default instead of spawning `4 × CPU cores` per instance.
- Funneled all 138 native FFI bindings in `pkg/duckdb` through `bloodduck_*` C shims (removing direct `duckdb_v2_*` exports from Blood), ordered static extension archives ahead of `duckdb_static`, and added `ws2_32` and `bcrypt` to Windows native link libraries.
- Raised the documented Linux x86-64 compiler minimum to Clang 18+ (for complete `x86-64-v3` detection) and versioned the macOS DuckDB archive cache layout for the six-archive set.
- Accelerated columnar scans and bulk writes with `O(1)` `CONSTANT` vector fast paths, 64-bit word validity sweeps, and single-pass Arrow buffer validation/copying.
- Simplified `README.md` install and optional adapter instructions and removed private-repo fallback wording from `SKILL.md`.

### Fixed

- Preserved parsed statement type across prepared `scan()`, `scan_named()`, and `arrow_stream()`, fixing active-result leak tracking on pool return and avoiding eager chunk/batch prefetch before `.next()` or `.advance()`.
- Interrupted unfinished streaming `Cursor` and `ArrowStream` handles on `close()` only when the exact handle is still active, eliminating blocking stalls on early stop without cancelling newer queries or breaking explicit transactions.
- Cached `CHANGED_ROWS` counts from prefetched DML chunks with checked zero-allocation extraction so `Cursor.finish()` reports exact affected rows both before and after `next()`.
- Qualified schema-only `TableRef` targets via `system.main.current_catalog()` after local column and table validation, preventing misrouting to same-named attached catalogs or shadowed `current_catalog()` macros.
- Validated local `Config` strings and directories before creating or attaching a database file on disk, ordered `enable_external_access` last during startup and post-attach setup, and serialized `Pool` shutdown/drain state under one mutex with cancellation reporting (`CANCELLED`).
- Hardened `Error.is_conflict()` and `no_transaction()` under `SET errors_as_json = true` (including `"Transaction conflict:"`), added Arrow offset/dictionary-key bounds checks and empty-batch destination checks, latched `Reader.write_ipc_stream` failures on retry, and added C bridge NULL/bounds guards, `UNION` tag validation, and `ERROR_RESOURCE_IN_USE`-aware environment teardown.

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
