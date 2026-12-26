# Embedded DuckDB for Blood

The driver owns a DuckDB 2.0.1 engine in the application process. The default build links DuckDB into a Blood 0.0.23 executable on Linux x86-64 with glibc, Apple Silicon macOS or Windows x64. [Building an application](../README.md) uses the precompiled release archives. No database server or engine compilation is required.

## Boundaries

| Package | Responsibility | Outside dependencies |
| --- | --- | --- |
| [duckdb](../pkg/duckdb) | Sessions, diagnostics, statements, transactions, native scans, column batches and the low-level Arrow stream | DuckDB v2 and host C/C++ libraries |
| [duckdb.sql](../pkg/sql-duckdb) | SQL literals, derived rows, transaction scopes and diagnostics | `duckdb` and Blood `sql` |
| [duckdb.arrow](../pkg/arrow) | Borrowed views, owned batches and nested inserts by column name | `duckdb` and Blood `arrow` |

Applications can pass an explicit connection or request `sql.Db`. There is no second session service to synchronize with SQL middleware. `duckdb.Engine` authorizes calls through the FFI boundary. Its raw methods are private. The adapters are independent.

### Version boundary

The [v2 header](https://github.com/duckdb/duckdb/blob/v2.0.1/src/include/duckdb_v2.h) exposes the required functions behind `DUCKDB_V2_API_ALLOW_UNSTABLE`. We pin it, the [static extension API](https://github.com/duckdb/duckdb/blob/v2.0.1/src/include/duckdb_static_extension.h) and the [library archives](https://github.com/duckdb/duckdb/releases/tag/v2.0.1) to the same release. Native startup verifies the runtime version. The [ABI check](../scripts/check-abi.py) compares the private Blood declarations to Clang's parsed C declarations and checks logical type IDs. Pointer-sized words never cross the public Blood API.

The C helpers own pointers, C structs, thread synchronization, length-delimited text conversion and operations that work on a whole vector. Blood owns the public types, parsing and binding policy, iteration and error propagation. The driver uses the v2 interfaces throughout. The isolated [feasibility probe](probe/run.sh) exercises the smaller direct ABI surface separately.

## Resource ownership

Each database is a separate instance. A POSIX mutex or exclusive Windows SRW lock protects the shared DuckDB environment and its reference count. This lets DuckDB detect repeated opens of the same canonical database path while any descendant handle is alive. Connections retain the engine instance. Statements, cursors, column batches and Arrow readers also retain the connection owner and environment. A control holds only a session ID that is never reused, so it keeps nothing open and fails safely once stale. The last close releases the underlying state. Blood linear handles express consuming close operations, and [compiler rejection tests](../scripts/test-ownership.sh) check double-close, escaped mutable access and private ABI calls.

An active result occupies the connection's execution slot. Tasks can borrow a `Database` or `Pool` and use separate connections to the same instance. The compiler refuses to share a connection. A connection can move between tasks, but not while a statement, cursor, batch or stream made from it is open. A C check enforces that last rule and relies on a Blood 0.0.23 task staying on one OS thread. A control can interrupt the current query from another task. Errors are copied into owned Blood diagnostics before native resources are destroyed. Use the [native guide](../docs/native-guide.md) for ownership and configuration details.

## Reads and writes

The native reader fetches one chunk at a time. It resolves the logical schema once and retains the first chunk if a dynamic statement only reveals its schema during execution. Vector views are borrowed until the next fetch or close. The bridge normalizes encodings before keeping any pointers because flattening a dictionary can move a shared child. It applies the selection index to both the physical value and the validity bit. The BIGINT sum and copy operations each cross the boundary once per column per chunk.

The owned row API copies results, including variable-sized text and binary data. Nested values use v2 child handles with bounded recursion. When binding nested groups, the driver infers types across empty and NULL children and checks that concrete siblings have identical logical types. This prevents a mixed list from silently rounding a large integer through a floating-point conversion. SQL expressions and target column casts remain DuckDB's responsibility.

The native bulk path writes fixed-width and variable-width column buffers into a DuckDB collection, binds that collection to one parsed `INSERT ... SELECT` and holds it until the result has drained. This is one statement with one set of constraints. Memory use includes the full staged collection. Split the source into batches when a bound is needed.

## Transactions

`Connection.tx` owns the begin, validation, commit and rollback sequence. The callback receives an immutable borrow. Prepared aliases share the connection's reservation, so a callback cannot return a live native or Arrow reader. `each_chunk` releases its cursor on every exit. The guard probes for an aborted transaction before commit and prevents reuse of a session after a failed rollback.

Transaction control is checked by the engine's parser. `EXPLAIN ANALYZE` and an expanding `PRAGMA` such as `IMPORT DATABASE` can run commands hidden behind the outer kind. The prepared, guarded and SQL adapter paths reject these wrappers. A raw native connection can execute trusted administrative statements outside a guard.

The [Blood SQL adapter](../pkg/sql-duckdb/README.md) runs queries one at a time on one connection per layer. A mutex protects each operation and is released before user code runs. Transaction identifiers are unique across layers. Portable SQL values use exact checked conversions. The adapter has a separate diagnostics service for native error details and materializes results for [Blood SQL](https://github.com/anomalyco/blood/blob/v0.0.23/pkg/sql/README.md).

[DuckDB 2.0.1's transaction grammar](https://github.com/duckdb/duckdb/blob/v2.0.1/src/parser/peg/grammar/statements/transaction.gram) lacks savepoints. SQL savepoint calls fail locally with `sql.Error.Usage` before the engine sees invalid SQL. A storage checkpoint cannot roll back a portion of a transaction.

## Arrow interoperability

The reader uses v2 Arrow execution and fetch. It releases the top-level schema and arrays according to the [Arrow C Data Interface](https://arrow.apache.org/docs/format/CDataInterface.html). Only DuckDB-produced arrays enter this boundary. The bridge checks each child path against its schema. Children and dictionaries belong to their parent, so only the root receives a release call.

`next_view` lends one batch. A synchronous C helper calls the Blood visitor on the caller’s thread with the Arrow buffer addresses and lengths. Neither DuckDB nor its workers receive the callback. No buffer pointer leaves the visitor. The [ownership probes](../scripts/test-ownership.sh) check that a live view prevents advancing or closing the reader and that callbacks cannot return or capture borrowed slices. `next_batch` copies into [Blood Arrow](https://github.com/anomalyco/blood/tree/v0.0.23/pkg/arrow) storage. A returned record batch survives reader advancement and close. Neither path uses IPC serialization.

The writer takes an owned record batch. It maps nested inputs onto a tree of typed DuckDB vectors, preserves independent validity and value offsets and follows dictionary keys before conversion. Variable-width values use DuckDB’s inline representation or an allocation in the vector’s arena. The writer checks UTF-8, decimal bounds and temporal conversions before executing one insert. Wrap multiple appends in a transaction for atomicity. The [Arrow guide](../pkg/arrow/README.md) describes the type mappings and limits.

Writes still copy into DuckDB-owned storage. Taking ownership of a caller’s live Blood buffers would require a lifetime and release protocol across engine threads. This version also omits custom functions and asynchronous scheduling.

## Native linkage

The [distribution builder](../scripts/package-client.py) prepares a separate Git branch for each target. Each has sibling packages named `duckdb`, `duckdb.arrow` and `duckdb.sql`. The native package contains the [same C bridge](../pkg/duckdb/src/bridge.c) and Blood sources as the checkout. Its manifest declares `lib_dirs: ["native"]` and names the static archives. Blood fetches and locks those files with the driver. The package has no setup hooks. A target-specific macro makes a mismatched branch fail at C compilation.

Blood 0.0.23 limits a package tree to [256 MiB](https://github.com/anomalyco/blood/blob/v0.0.23/compiler/drive_core/workspace/pkg_mount.blood). A [GitHub blob](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github) must fit in 100 MiB. Putting all three sets of libraries together exceeds the first limit, and the original Linux and Windows core archives exceed the second. The [Linux repacker](../scripts/compact-linux.sh) shortens redundant ELF section names while preserving separate sections and public symbols. macOS uses the official arm64 archives unchanged. The [Windows repacker](../scripts/repack_windows.py) distributes intact COFF objects across smaller library files for LLD. Every output library has a [pinned checksum](../scripts/client-libraries.json).

All three package builds embed DuckDB. Linux retains normal system dependencies including libstdc++. macOS uses Apple's C and C++ runtimes. Windows packages use [DuckDB built from the release sources](../scripts/build-windows-engine.ps1) with the DLL C runtime (`/MD`) selected by stock Blood. The checkout's separate standalone Windows example uses the official DuckDB `/MT` archives with a [Clang adapter](../scripts/windows-clang.c). Linux source builds also support fully static glibc or a shared engine for development. These options belong to the source checkout.

## Verification and measurement

The [Linux release gate](../RELEASING.md#linux-source-release) rebuilds the source bundle and runs the same tests against both linkage modes. It also checks the compiler boundary, direct native operations, sanitizer builds, installation and a real external consumer. The [native bundle checks](../RELEASING.md#native-binary-bundles) run on each target. All wrappers verify archive digests before extraction. Linux trusts the local compiler user's private cache and checks metadata against a receipt before reuse. Unexpected changes cause a new verification and extraction. macOS and Windows verify each cached library digest and refuse unexpected files. The locally compiled Windows adapter has its own cache entry keyed by its source and Clang identity.

The [Rust neo harness](https://github.com/duckdb/duckdb-rs/tree/077b7d05521d5f36689c6d68d0da7807755a5122/crates/duckdb-neo/benches) informed fixture design and prepared execution workloads. Go's [mixed-type round trips](https://github.com/duckdb/duckdb-go/blob/ce6885be28983cbf4c65878d1fa3dd7e13175c11/types_test.go), [nested appends](https://github.com/duckdb/duckdb-go/blob/ce6885be28983cbf4c65878d1fa3dd7e13175c11/appender_test.go) and [row and chunk callbacks](https://github.com/duckdb/duckdb-go/blob/ce6885be28983cbf4c65878d1fa3dd7e13175c11/table_udf_test.go) illustrate different workloads. Cross-language comparisons require the same engine, inputs and ownership contract.

The [benchmarks](../bench/README.md) compare a checked C baseline with the native cursor, exercise lookup and insert strategies, compare owned and streamed reads, measure peak resident memory during a large scan and time the edit loop. They use repeated samples and result checks. Measurements on generated in-memory data are specific to that workload. File I/O, application startup and multi-worker scaling deserve separate measurements before making claims about them.
