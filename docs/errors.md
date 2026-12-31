# Errors and troubleshooting

Find Bloody Duck error messages and failure codes by symptom, with causes and fixes for native apps, adapters and browser apps.

This project is experimental and pre-1.0 (`v0.2.2`). It is pinned to Blood 0.0.28 and DuckDB 2.0.1.

## Error model at a glance

| Layer | Type | Code / shape |
| --- | --- | --- |
| Native driver (`duckdb`) | `duckdb.Error` | `code: i32`, `message: str`. Use `e.kind()` (`duckdb.ErrorKind`) for structured classification. Local errors use `-2`, or `CLOSED` (`-6`), `POOL_TIMEOUT` (`-7`) and `CANCELLED` (`-8`) for [pools](#pools-and-parallel-tasks); positive codes come from DuckDB v2 ([duckdb_v2.h](../pkg/duckdb/src/duckdb/duckdb_v2.h)). `exec_script_indexed` wraps failures in `duckdb.ScriptError { statement, error }`. |
| SQL adapter (`duckdb.sql`) | `sql.Error` | Mapped variants (`Busy`, `Connection`, `Decode`, `Syntax { at: 0 }`, `Transaction`, `Constraint`, `Usage`, `Internal`). Inspect the last native error with `Diagnostics.last_error()`. |
| Arrow adapter (`duckdb.arrow`) | `duckdb.Error` or `arrow.Error` | Local driver/layout errors use `duckdb.Error` with `code = -2`. |
| Browser Blood client (`duckdb.web`) | `duckdb.web.Error` (local) / `.Failed(str)` (host) | Local checks fail before sending; host and DuckDB failures arrive as `.Failed(message)` (truncated to 4,096 characters). |
| Browser JS host | JavaScript `Error` / `TypeError` / `RangeError` | Rejected promises or thrown validation errors; private auth failures are sanitized. |

## Handle duckdb.Error in native code

After ordinary SQL, parameter, or arity errors, the connection remains usable. Only a failed cleanup rollback inside `Connection.tx` poisons the connection.

```blood
test "errors guide: inspect DuckDB and local error codes" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let missing = try conn.exec("SELECT * FROM nonexistent_errors_table")
        if missing is .Err(e) {
            assert e.code > 0
            assert e.message.contains("nonexistent_errors_table")
        } else {
            assert false
        }

        let arity = try conn.scalar_i64_params("SELECT ?::BIGINT", [])
        if arity is .Err(e) {
            assert e.code == -2
            assert e.message.contains("Expected 1")
        } else {
            assert false
        }

        assert conn.scalar_i64("SELECT 42::BIGINT")? == 42
    }
}
```

## Compiler version and stale locks

Check `blood --version` and the `toolchain` field in `package.blood` or the enclosing `workspace.blood`. Blood 0.0.28 can print the launcher version even when a command refuses an older project pin. A filtered test can pass under an older compiler even when `blood check` fails with `argument_arity_mismatch` in `Pool.open`. For a new project, install Blood 0.0.28 if missing and pin it locally. On Windows use the [official installer](https://github.com/anomalyco/blood/releases/tag/v0.0.28) for the first step.

```sh
blood toolchain install 0.0.28
blood toolchain use 0.0.28
blood --version
```

In an existing project, check the package and workspace pins before changing versions. After a compiler change, `blood pkg fetch` can report `dependency pins, capabilities or FFI rejected; run blood pkg fetch` if the lockfile still points to older Blood packages. Confirm the intended compiler is active, run `blood pkg lock` and then `blood pkg fetch`. Review the `package.lock` diff. Keep the existing `.blood` store.

## Setup, linking, and extensions

If a native build fails during linking, check the compiler output and the free space and user quota in the temporary directory. A full `/tmp` can hide the underlying Clang diagnostic. On Linux or macOS, retry with a private temporary directory on a volume with space. This changes only the test process.

```sh
scratch=$(mktemp -d "$HOME/blood-build.XXXXXXXX") && TMPDIR="$scratch" blood test
```

Native validation messages written by the client return `duckdb.Error` with `code = -2`, except the pool codes [below](#pools-and-parallel-tasks). A call that fails without DuckDB error text keeps its original code and reports `"DuckDB call failed ($code)"`, as described in the next table. Where a quoted message shows a Blood interpolation token such as `$code`, `$arity`, `$expected`, `$supplied`, `$name`, `$col`, `$kind`, `$fmt`, or `${field.name}`, the actual runtime value replaces the token (for example `"Expected 1 bound parameter(s), got 0"`).

| Message | Trigger | Fix |
| --- | --- | --- |
| `"Expected DuckDB v2.0.1. Check the linked library."` | Native startup detects a DuckDB library version other than `v2.0.1` (internal code `-5`, mapped to `code = -2`). | Re-download and verify the DuckDB v2.0.1 static archive (see [README](../README.md#install-in-your-application)) and check that `LIBRARY_PATH` / `LIB` points to it. |
| `"DuckDB call failed ($code)"` | Any nonzero code (positive or negative, other than `-3`, `-5`, `-9`, `-10`, `-11`, `-12`, `-13`) returned without DuckDB error text. | Inspect `code` against [duckdb_v2.h](../pkg/duckdb/src/duckdb/duckdb_v2.h) and check the failing call inputs. |
| `"Could not register core functions"` / `"Could not register ICU"` / `"Could not register JSON"` / `"Could not register Parquet"` / `"Could not register loadable extensions"` / `"Could not register HTTP extension support"` | Static extension registration failed during startup. | Confirm the matching DuckDB v2.0.1 static libraries (`core_functions_extension`, `icu_extension`, `json_extension`, `parquet_extension`, `duckdb_loadable_extensions`, and `duckdb_httplib`) are linked. |
| `"Empty allowed directory"` / `"NUL in memory limit"` / `"NUL in extension directory"` / `"NUL in temp directory"` / `"NUL in max temp directory size"` / `"NUL in allowed directory"` / `"NUL in config option value"` / `"NUL in database path"` / `"NUL in SQL"` | Empty `allowed_directories` entry or embedded `\0` byte in `Config` fields, path, or SQL text. | Supply nonempty directory paths and remove NUL bytes from paths, config values, and SQL strings. Bind binary data as `.Bytes` or `.Text` parameters instead. |

## SQL execution, scalars, and cursors

| Message | Trigger | Fix |
| --- | --- | --- |
| `"Expected one SQL statement"` | Empty or comment-only SQL passed to a single-statement call. | Provide exactly one SQL statement. |
| `"Multiple SQL statements are not allowed"` | Semicolon-separated statements passed to `exec`, `scalar`, `query`, `scan`, or `prepare`. | Split into separate calls or use `conn.exec_script(sql)` for trusted multi-statement scripts. |
| `"Expected one row, got none"` / `"Expected exactly one row"` / `"Expected exactly one column"` | `"Expected one row, got none"` comes from `scalar_i64`/`scalar_i64_params`/`Statement.scalar_i64*` on an empty first chunk; `scalar`/`Statement.scalar` emits `"Expected exactly one row"` on 0 rows. More than 1 row or wrong column count emits `"Expected exactly one row"` / `"Expected exactly one column"`. | Ensure the query returns a single 1×1 cell, or switch to `query`/`scan`. |
| `"Expected BIGINT"` | `scalar_i64` received a non-`BIGINT` logical type (for example `INTEGER` or `HUGEINT` from `sum(BIGINT)`). A `NULL::BIGINT` passes the type check and fails with DuckDB error `2001` (`ERROR_INPUT_INVALID`), not `"Expected BIGINT"`. | Cast explicitly (such as `sum(cents)::BIGINT`) or use `conn.scalar(sql, params)` for wide or nullable values. |
| `"Column out of bounds"` / `"Cell out of bounds"` | Index past `column_count()` or `row_count()`. | Check `column_count()`/`row_count()`, and call `cursor.next()?` before reading cells. |
| `"Ambiguous column $name"` / `"Unknown column $name"` | `Cursor.index_of(name)` matched multiple columns or none (case-sensitive). | Alias columns uniquely in SQL or use positional indices. |
| `"BIGINT sum overflow"` | `Cursor.sum_i64` subtotal overflowed signed 64-bit range. | Aggregate in SQL (`sum(col)`) or read cells individually into a wider type. |
| `"Expected a BIGINT column in an active chunk"` | `sum_i64` or `copy_i64` called on a non-`BIGINT` column or before `next()?` / after end. | Advance with `next()?` and cast the column to `BIGINT`. |
| `"Destination is shorter than the chunk"` | `copy_i64` destination slice is smaller than `cursor.row_count()`. | Allocate or resize the buffer to at least `cursor.row_count()`. |
| `"Column contains NULL"` | `copy_i64` encountered a `NULL` in a `BIGINT` column. | Filter or coalesce NULLs in SQL, or read cells via `cursor.value(row, col)`. |
| `"Invalid column name"` / `"Invalid column type"` / `"Invalid UTF-8"` | Non-UTF-8 column metadata or text value returned. | Cast or sanitize the value in SQL. |
| `"Metadata field is too long"` / `"Invalid UTF-8 in schema"` | `describe` received oversized or non-UTF-8 schema metadata. | Alias or shorten column names and avoid invalid UTF-8. |
| `"Cannot describe transaction control or expanding statements"` | `describe` called on transaction control, `EXPLAIN`, or a `PRAGMA` wrapper (statement kinds 9, 14 and 17). A setting such as `PRAGMA threads=1` is allowed. | Describe only regular queries and DML. |
| DuckDB code `2005` on `describe` | Dynamic `PIVOT` whose output schema depends on execution. | Run the query with `scan`, `query`, or an Arrow reader instead of `describe`. |

## Transactions and guards

| Message | Trigger | Fix |
| --- | --- | --- |
| `"DuckDB does not support nested transactions"` | Starting `conn.tx` while already inside `conn.tx`. | Keep managed transactions flat; DuckDB 2.0.1 has no savepoints. |
| `"Cannot start a transaction or return a live stream inside tx. Use each_chunk for scoped reads."` | Calling `scan`, `Statement.scan`, `arrow_stream`, `Statement.arrow_stream`, `duckdb.arrow.query`, or `duckdb.arrow.query_prepared` while `tx` already holds the session reservation. (Starting `conn.tx` with an unfinished `SELECT` cursor or stream is instead rejected by DuckDB's own `BEGIN TRANSACTION` error.) | Inside `tx`, use `each_chunk`, `query`, or `scalar`. Close existing cursors/streams before starting `conn.tx`. |
| `"Cannot issue transaction control inside tx"` | Running transaction control, `EXPLAIN`, or a `PRAGMA` wrapper (statement kind 17, such as `IMPORT DATABASE`) inside `tx`. Assignments such as `PRAGMA threads=1` may be classified as settings and allowed. | Let `tx` manage begin/commit/rollback. Run `EXPLAIN` and `PRAGMA` wrappers outside `tx`. |
| `"Cannot prepare transaction control SQL"` | Passing transaction control, `EXPLAIN`, or a `PRAGMA` wrapper (statement kind 17, such as `IMPORT DATABASE`) to `conn.prepare`. | Execute those statements directly with `conn.exec` outside `tx`. |
| `"Rollback failed. Close this connection and open another."` | Cleanup rollback in `tx` or `Pool.with` failed; the connection is poisoned. A statement that another thread kept from a lent connection also reports this if the checkout had used manual transactions. | Close the `Connection` and open a new one with `db.connect()?`. |
| DuckDB code `6002` containing `"Failed to commit"` | Write conflict at commit time (for example duplicate primary key). | The guard rolls back and leaves the connection reusable. Retry if `e.is_conflict()`; otherwise report it. |
| DuckDB code `6002` containing `"Current transaction is aborted"` | An earlier statement failed inside a transaction. | A `COMMIT` that reports this has rolled the transaction back. After any other statement call `conn.rollback_if_active()?`. |
| DuckDB code `6002` containing `"cannot rollback - no transaction is active"` | Manual `ROLLBACK` when no transaction is active. | Use `conn.rollback_if_active()?` to ignore only this condition. |

## Pools and parallel tasks

Codes are `-2` unless shown.

| Code or message | Trigger | Fix |
| --- | --- | --- |
| `CLOSED` (`-6`) `"The pool is closed"` | A checkout during or after `Pool.shutdown`. | Stop the worker, or open the database again. |
| `POOL_TIMEOUT` (`-7`) `"No pooled connection became free in $ms ms"` | Every connection stayed in use. A nested checkout on a full pool also ends here. | Shorten checkouts, raise `max_connections` or `acquire_timeout_ms`, or pass the connection down instead of nesting. |
| `CANCELLED` (`-8`) `"Cancelled while waiting for a pooled connection"` | The scope was cancelled during the wait. | Let the task end. |
| `"The checkout body replaced its connection"` | The `Pool.with` body swapped another connection into place. | Use the connection you were given. |
| `"The checkout ended with an open transaction, which was rolled back"` | The `Pool.with` body ran `BEGIN` and returned without `COMMIT`. | Use `conn.tx`. |
| `"The checkout ended with an open cursor or stream, which was stopped"` | The `Pool.with` body kept a cursor or Arrow stream of a `SELECT` that was not read to its end. | Read it to the end or close it inside the body. |
| `"Expected max_connections in 1..65536"` | `PoolConfig.max_connections` is out of range. | Use a value in the range. The default is 8. |
| `"Close the statements, cursors, batches and streams of this connection before using it on another thread."` | A connection moved to another task while something made from it stayed open. `Pool.with` also reports this when a body lent its connection. Statements that already committed stay committed. | Close those handles before moving the connection, or give each task its own. |
| Compiler error `worker_violation` | A task borrows a `Connection`, `Statement`, `Cursor`, `ColumnBatch` or `ArrowStream`. | Borrow the `Database` or a `Pool` and connect inside the task. |
| DuckDB code `6002` where `e.is_conflict()` is true | Two transactions changed the same data. | [Run the whole transaction again](native-guide.md#retry-conflicts). |

## Prepared statements, values, and nested types

| Message | Trigger | Fix |
| --- | --- | --- |
| `"Expected $arity bound parameter(s), got 0"` / `"Expected $expected bound parameter(s), got $supplied"` | Parameter slice length does not match distinct parameter keys (`client.blood` formats `$arity`; `prepared.blood` formats `$expected`/`$supplied`, e.g. `"Expected 2 bound parameter(s), got 1"`). | Supply every distinct key (even if `[]` would otherwise read a session variable). Check `stmt.parameter_count()`. |
| `"Expected a nonempty parameter name without a prefix or NUL"` | Named parameter is empty, starts with `$`, or contains `\0`. | Pass names without `$`, e.g. `NamedValue { name: "amount", value: .Int(1) }`. |
| `"Duplicate parameter name"` | Same name passed twice (ASCII case-insensitive). | Pass each distinct parameter key once. |
| `"Changed row count overflow"` | `exec_many` total changed rows exceeded `u64.MAX`. | Batch fewer rows per call. |
| `"Parameter nesting exceeds 64 levels"` / `"Result nesting exceeds 64 levels"` | Composite value nested deeper than 64 levels. | Flatten or serialize the structure in SQL. |
| `"Bind the active member and explicitly construct the UNION in SQL"` | Binding a `.Union` value directly. | Bind the active member and call `union_value(...)` in SQL. |
| `"Expected one or more bits"` / `"Expected a sequence of zeros and ones"` | Invalid `.Bit` string. | Pass a nonempty string containing only `'0'` and `'1'`. |
| `"Decimal value, precision or scale out of range"` | Invalid `.Decimal` bounds (precision `1..38`, `scale <= precision`, unscaled fits). | Fix precision, scale, or unscaled magnitude. |
| `"DATE outside DuckDB range"` | `.Date(i32.MIN)`. | Use a valid date or infinity sentinel supported by DuckDB. |
| `"Time outside 00:00 to 24:00"` / `"Time or UTC offset out of range"` | `Time` outside `0..=86400000000` (micros) or `TimeNs` outside `0..=86400000000000` (ns); `TimeTz` `micros` outside `0..=86400000000` or `offset_seconds` outside `-57599..=57599`. `24:00:00` is allowed. | Clamp or validate time and offset before binding. |
| `"Timestamp outside DuckDB's microsecond range"` | `TimestampS` outside `±9223372036854` or `TimestampMs` outside `±9223372036854775` (except `±i64.MAX` sentinels). | Keep values within DuckDB's microsecond range or use infinity sentinels. |
| `"Unsupported column type $name at index $col. Use an explicit SQL cast."` / `"Unsupported DuckDB type id $kind. Use an explicit SQL cast."` / `"Unsupported nested type id $kind. Use an explicit SQL cast."` / `"Unsupported nested scalar type id $kind. Use an explicit SQL cast."` | Result column or nested type (such as `GEOMETRY` or `VARIANT`) is not mapped to `duckdb.Value` (e.g. `"Unsupported column type GEOMETRY at index 0. Use an explicit SQL cast."`). | Cast the column or nested field in SQL (for example to `VARCHAR` or `BLOB`). |
| `"List or array elements, map keys and map values must each have one exact type, including decimal precision and scale"` | Mixed element, key, or value types in a composite parameter. | Normalize element types and decimal precision/scale before binding. |
| `"Empty or NUL-containing field name"` / `"Duplicate struct field name"` / `"Expected at least one struct field"` / `"Expected at least one fixed array element"` / `"Map keys cannot be NULL"` / `"Expected a composite parameter"` / `"Expected paired map children"` / `"Expected a union tag and value"` / `"Invalid union tag"` / `"Invalid UTF-8 in field name"` / `"Invalid UTF-8 in nested value"` / `"Expected a text representation"` | Invalid composite structure or malformed nested cell decoding. | Provide nonempty unique field names, at least one field/element, non-null map keys, valid UTF-8, and valid composite layouts. |

## Bulk inserts (`ColumnBatch` and `column_tree`)

| Message | Trigger | Fix |
| --- | --- | --- |
| `"Expected 1 to 65535 columns"` / `"Expected 1 to 65535 column nodes including all children"` | Empty or oversized batch schema. | Stay within 1–65,535 columns/nodes. |
| `"Expected decimal precision in 1..38 and scale within precision"` | Invalid `ColumnType.Decimal { precision, scale }`. | Use precision `1..38` and `scale <= precision`. |
| `"Invalid column tree. Check the slot order, field counts, array widths and nesting depth."` | Preorder tree layout invalid (depth >64, array product >16,384, expanded slots >65,535, or invalid scalar `Decimal` inside `column_tree`). | Emit parent before children in depth-first order within those limits and validate scalar decimal precision/scale. |
| `"Invalid write to column $col. Check values, type, order, length, offsets and batch state."` | Wrong slot order, type, length, offsets, UTF-8, already-sealed batch, or `write_group` exceeding 33,554,432 child positions. | Write columns in slot order with matching row counts up to `batch.capacity()` and child positions `<= 33,554,432`. |
| `"Invalid text column length"` / `"Text value exceeds DuckDB's size limit"` | `values.len` exceeds `33,554,432` (applies to both flat and nested batches; count of values, not byte length), or a flat batch is empty or exceeds `capacity()`. Nested text accepts `[]`. Individual values over `u32.MAX` bytes emit `"Text value exceeds DuckDB's size limit"`. | Split into smaller batches or reduce value size. |
| `"Expected a nonempty identifier without NUL"` / `"Catalog requires a schema name"` | Empty or NUL-containing identifier in `insert_columns` / `insert_columns_into`, or `TableRef` specifying `catalog` without `schema`. | Supply literal nonempty identifier names (in `insert_columns`, a dot is part of the name) and always pair `catalog` with `schema` in `TableRef`. |
| `"Column batch belongs to a different connection"` | Passing a `ColumnBatch` to another connection. | Insert on the connection that created the batch. |
| `"Column names must match the batch width"` | `names.len` differs from top-level batch width. | Pass only top-level column names matching the batch width. |
| `"Column batch incomplete or already inserted"` | Missing column writes or reusing a batch after `insert_columns`/`insert_columns_into` succeeded at binding (pre-bind validation failures leave the batch reusable; execution failures after binding leave it sealed). | Write every column, then call `batch.reset()?` to reuse the batch or allocate a new one. |

## Native Arrow bridge and `duckdb.arrow`

| Message | Trigger | Fix |
| --- | --- | --- |
| `"Unsupported Arrow field or extension metadata"` / `"Invalid Arrow field name"` / `"Invalid Arrow format"` / `"Invalid Arrow child layout or length"` / `"Invalid or unsupported Arrow buffer layout"` / `"Missing Arrow buffer callback"` / `"Unsupported Arrow layout"` / `"Arrow buffer size changed"` | Low-level `ArrowStream` encountered an invalid or unsupported Arrow layout. | Check schema/extension types and avoid holding borrowed buffer slices past the callback. |
| `"Unsupported Arrow format d:38,0 for HUGEINT or UHUGEINT. Cast to DECIMAL(38,0) when in range or VARCHAR for all digits."` | DuckDB exported `HUGEINT`/`UHUGEINT` through Arrow `d:38,0`. | Cast explicitly to `DECIMAL(38,0)` or `VARCHAR` in SQL. |
| `"Arrow reader cannot resume after a failed batch"` | Calling `next_view`/`next_batch`/`write_ipc_stream` after a batch or sink error. | Close the reader and rerun the query. |
| `"Unsupported Arrow format $fmt"` (and nested/decimal/buffer/dictionary variants) | Unsupported or malformed Arrow schema or buffer. | Cast unsupported types (such as maps/unions/extensions) in SQL before exporting. |
| `"Empty or NUL-containing Arrow destination identifier"` / `"Arrow destination catalog requires a schema name"` / `"Unsupported Arrow extension in column ${field.name}"` / `"Unsupported decimal precision or scale in column $name"` / `"Unsupported Arrow input type in column $name"` / `"Arrow input requires 1 to 65535 columns"` | Invalid table/schema/catalog identifier, `catalog` without `schema`, extension, decimal, type, or column count on `duckdb.arrow.append` / `append_into`. | Match supported Arrow types and column limits, pair `catalog` with `schema`, and strip extension metadata first. |
| `"Too many expanded Arrow columns"` / `"Too many Arrow child values in one chunk"` / `"Arrow dictionary or scattered binary column exceeds the gather limit"` / `"Arrow primitive gather exceeds its limit"` | An input batch exceeds the staging limits of `duckdb.arrow.append`. | Split the input batch into smaller Arrow batches before appending. (`batch_size` applies to reader queries only; `append` takes a single batch.) |
| `"Arrow column $col $label $row: $reason"` | Temporal conversion failure: `"Date64 requires whole days"`, `"Date outside DuckDB's finite range"`, `"Time must be at least 00:00 and strictly before 24:00"`, or `"Timestamp outside DuckDB's finite range"`. | Fix the out-of-range or non-day-aligned temporal value at the reported column and index. |

## SQL adapter (`duckdb.sql`)

`duckdb.sql` maps DuckDB error codes to `sql.Error` variants without local message strings:

| DuckDB code | `sql.Error` variant |
| --- | --- |
| `3001`, `POOL_TIMEOUT` (`-7`) | `Busy` |
| `1001`–`1006`, `3003`, `CLOSED` (`-6`) | `Connection` |
| `2003`, `4001`–`4006` | `Decode` |
| `5001`, `5002` | `Syntax { at: 0 }` |
| `6002` | `Transaction` |
| `6003` | `Constraint` |
| `2001`, `2002`, `2004`, `2005`, `3004`–`3006`, `5003`, `5009`–`5011`, `6001`, `7001`–`7003`, or other negative driver codes (except `-1`, `-6`, `-7`, `-8`) | `Usage` |
| Other (including `-1`, `3002`, `8002`, `8003`, `CANCELLED` `-8`) | `Internal` |

Local adapter rules:
- Savepoint calls and nested `sql.InTx`/`sql.tx` return `Usage`; a second direct `Db.begin` while active returns `Busy`.
- Stale transaction handles, empty batches inside invalid transactions, and commit conflicts return `Transaction`.
- Call `duckdb.sql.Diagnostics.last_error()` for the most recent native `duckdb.Error` (note: local Blood decode failures do not update it, and a subsequent successful query leaves the prior error).

## Browser client, JS host, and limits

| Message | Trigger | Fix |
| --- | --- | --- |
| `"DuckDB web request queue is full"` / `"DuckDB web request IDs exhausted"` | `pending()` (queued + transmitted awaiting completion) reached `MAX_PENDING = 256`, a frame would exceed `MAX_QUEUE_BYTES` (32 MiB), or request IDs reached `u32.MAX`. | Drain completed requests before queuing more. |
| `"DuckDB web request header exceeds 1 MiB"` / `"DuckDB web payload exceeds 16 MiB"` | Header > 1,048,576 bytes or payload > 16,777,216 bytes (excluding 4-byte frame length). | Split batches or reduce query/payload size. |
| `"Expected UTF-8 without NUL and a nonempty table name"` / `"Invalid or unsupported Arrow IPC stream"` / `"Expected one non-null value of the requested integer type"` / `"No matching in-flight DuckDB web request"` / `"Unexpected DuckDB web response"` | Blood client `InvalidText`, `InvalidArrow`, `InvalidScalar`, `UnknownRequest`, or `InvalidResponse`. | Provide valid UTF-8/nonempty table name, valid IPC framing, 1×1 non-null integer scalar, and matching request/response protocol frames. |
| `"The Blood bridge supports at most 16 MiB per response"` / `"maxBytes must be an integer between 1 and 67108864"` / `"files must be a boolean"` / `"allowFullReads must be a boolean"` | `attach` rejects `maxBytes` > 16 MiB; direct `openEngine` accepts integer `1..67,108,864`; boolean option type check failed. | Keep `maxBytes <= 16777216` with `attach` and pass valid option types. |
| `"DuckDB data exceeds maxBytes (…)"` | A result, upload, file read or stream batch exceeded the configured limit. | Project fewer columns, aggregate, or stream the data. |
| `"DuckDB data exceeds maxUploadBytes (…)"` | The file exceeds the host's input limit. | Raise `maxUploadBytes` (up to 64 MiB) and use [direct registration](browser.md#larger-local-files). |
| `"Await the active file operation before continuing"` / `"Cannot access files during an active drain"` | A host file operation overlapped with another file operation or an active `drain()`. | Await one host file operation at a time, between completed `drain()` calls. |
| `"Expected a simple ASCII file name without a path or URL"` / `"Expected a simple file name without a path or URL"` | File buffer name or remote/private alias fails `/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/`. | Pass a simple name (no leading dot, slash, backslash, URL, or NUL). Local buffers are `files/<name>`; remote/private aliases are `remote/<name>`. |
| `"DuckDB is closed"` / `"Enable files to use in-memory file buffers"` / `"No such DuckDB file: <name>"` / `"Invalid DuckDB file size"` / `"DuckDB file size changed while reading"` | Calling operations on a closed engine, using file APIs with `files: false`, unknown file name, or corrupted/changed buffer size. | Keep the engine open, set `files: true`, register the file first, and avoid concurrent buffer changes. |
| `"DuckDB resource limit reached"` / `"Invalid or closed DuckDB <kind>"` | Host exceeded `MAX_RESOURCES = 1,024` live resources, exhausted the resource ID range, or received an invalid or closed handle. | Close unused connections, statements, and streams. |
| `"Expected an array of parameters"` / `"Expected Uint8Array data"` / `"Expected one complete Arrow IPC stream with an end marker"` / `"Invalid Arrow insert options"` | Invalid parameter array, non-`Uint8Array` upload, malformed/unterminated IPC stream, or invalid `insertArrow` options. | Pass a parameter array, `Uint8Array`, complete modern IPC stream with EOS marker, and valid table name/boolean `create`. |
| `"Close active DuckDB streams before accessing files"` | Calling file operations while a stream is open. | Finish or close all open streams first. |
| `"Close the active DuckDB stream first"` | Issuing a new statement on the same connection as an open stream (rejected before auth/settlement). | Close the stream on that connection explicitly first. |
| `"DuckDB stream was closed because private file access changed"` | A grant change on another connection closed streams opened under an earlier grant. | Call `close()` on the affected stream and run a new query. |
| `"Integer is outside the exact JavaScript bind range"` / `"Cannot bind non-finite values or negative zero"` / `"Unsupported or lossy DuckDB parameter. Bind exact numeric text and cast it in SQL, e.g. ?::DOUBLE"` | Lossy or non-finite browser bind parameter. | Bind exact numeric text and cast in SQL (`?::DOUBLE`, `?::BIGINT`). |
| `"Expected an array of DuckDB extensions"` / `"Serve the DuckDB host and extensions from the page origin"` / `"Expected \"json\" or \"parquet\""` | Non-array `extensions` option, cross-origin extension asset, or unknown extension name. | Pass an array containing only `'json'` and/or `'parquet'`, served signed from the page origin at `extensions/v2.0.1/wasm_eh/`. |
| `"Unexpected DuckDB engine: " + version + " / " + platform` | Browser Wasm did not report `v2.0.1` and `wasm_eh`. | Serve the matching DuckDB-Wasm assets. |
| `"Missing Blood export " + key` / `"Invalid Blood memory or app handle"` | Custom loader missing one of the four functions (`blood_alloc`, `blood_free`, `duckdb_next`, `duckdb_receive`), missing/invalid `WebAssembly.Memory` (`memory`), or invalid handle. | Export the four functions plus `memory` (`WebAssembly.Memory`) and pass a non-zero `bigint` handle. |

## Private S3 authentication, config, and runtime

| Message | Trigger | Fix |
| --- | --- | --- |
| `"Private file authentication failed"` / `"Private file authentication timed out"` | Provider threw/rejected, publication acknowledgement failed, or either sequential 5,000 ms step (prepare or publish; up to ~10,000 ms total) timed out. Provider causes are intentionally hidden. | Inspect your backend auth endpoint and retry; check token expiry and network reachability. |
| `"Presigned URL expiration must be a valid Date"` / `"...finite Date"` / `"Presigned URL expiration is not in the future"` / `"Presigned URL renewal must keep the same origin and pathname"` | Internal `web/host/private.mjs` validation errors (visible directly only when importing `private.mjs`; `openEngine`/`attach` catch them and report `"Private file authentication failed"`). | Return `{ url, expiration }` with a future finite JS `Date` (convert ISO strings with `new Date(iso)`) and keep the same origin and pathname on renewal. |
| `"File aliases must be distinct"` | Same alias appears in both `remoteFiles` and `presignedFiles`. | Give every alias a unique simple name. |
| `"Expected an s3://bucket/key URI"` / `"Invalid S3 bucket name"` / `"Invalid S3 object key"` / `"S3 object keys must use simple unreserved path segments"` / `"Invalid S3 region"` / `"Invalid S3 endpoint: expected a secure HTTPS origin"` | S3 config failed validation: missing/empty bucket or key (`"Expected an s3://bucket/key URI"`), key > 1,024 chars (`"Invalid S3 object key"`), forbidden key segments like `.`, `..`, globs, or `%` (`"S3 object keys must use simple unreserved path segments"`), or invalid bucket/region/endpoint. See [remote-data.md](remote-data.md). | Fix URI format, bucket, key length/segments, lowercase region, or HTTPS origin endpoint. |
| `"Private file access was denied (HTTP " + status + ")"` / `"Private file request was redirected"` / `"Private file requires an HTTP 206 partial response"` / `"Private file HEAD request failed (HTTP " + status + ")"` | Server rejected auth, redirected, or returned an unexpected HTTP status. | Return direct responses without redirects, allow `GET` (and `HEAD` for temp credentials), and support HTTP `206` byte ranges. |
| `"Private file returned an invalid byte range"` / `"Private file returned an invalid length"` / `"Private file response is not readable"` / `"Private file returned an invalid range body"` | Missing or invalid `Content-Range`/`Content-Length`, unreadable response, or mismatched range body length. | Expose `Content-Range` and `Content-Length` via CORS and return exact matching range bodies. |
| `"Private file endpoint is invalid"` / `"Private file range is invalid"` / `"Private file read buffer is invalid"` / `"Private file metadata allocation failed"` / `"Private file is not available"` / `"Private file is not open"` / `"Private file could not be opened"` / `"Private file could not be read"` | Worker-side private runtime endpoint, range, buffer, or open/read failure. | Refresh the grant, check object URL/endpoint config, and ensure immutable objects remain readable. |
| `"Invalid private grant"` / `"Invalid private alias"` / `"Duplicate private alias"` / `"Invalid private presigned URL"` / `"Invalid private object URL"` / `"Invalid private session"` / `"Private session is expired"` / `"Private objects require a session"` | The private worker rejected the grant snapshot sent by the host: unknown fields, a malformed or repeated alias, an invalid URL, a missing or expired session, or objects without a session. Through `openEngine` or `attach` this surfaces as `"Private file authentication failed"`. | Check the option shapes in [remote data](remote-data.md): distinct aliases, HTTPS presigned URLs, `s3://bucket/key` URIs, a valid region and a future credential `expiration`. |
| `"Private files are read-only"` / `"Private file size changed between reads"` | Write attempted on a private alias, or object overwritten while reading. | Treat private aliases as read-only and use immutable/versioned objects. |

## Frequently asked questions

**Does DuckDB 2.0.1 support savepoints?**
No. Keep `Connection.tx` and `sql.tx` flat. `CHECKPOINT` flushes storage and cannot roll back part of a transaction.

**Why does `exec` reject `"INSERT ...; SELECT ..."`?**
Only `conn.exec_script(sql)` and `conn.exec_script_indexed(sql)` execute multiple statements. Single-statement APIs parse the full input first and reject multiple statements before executing the first one.

**Why does `conn.scalar_i64("SELECT sum(cents) FROM sales")` fail?**
DuckDB widens `sum(BIGINT)` to `HUGEINT`, and `scalar_i64` performs no implicit casts. Use `sum(cents)::BIGINT` when the total fits in `i64`, or use `conn.scalar(sql, [])` to receive `.HugeInt` (or `.Null` for empty input).

**Can the browser engine persist databases across page reloads?**
No. OPFS and persistent storage are disabled in the browser host.

**Is Windows 10/11 desktop verified?**
No. CI exercises Windows on Windows Server only; desktop Windows 10/11 has not yet been verified.

**How do I upgrade or keep a pinned version?**
Each release tag (such as `@v0.2.2`) is pinned to Blood 0.0.28 and DuckDB 2.0.1. To keep your current commit, replace `tag` with the `source.commit` SHA from `blood pkg info duckdb --json` across all DuckDB dependencies and run `blood pkg lock`. To upgrade intentionally, update the tag and run `blood pkg update`, then review the lockfile.

## Next

- [Native guide](native-guide.md)
- [Native API reference](native-api.md)
- [Adapters: Blood SQL and Arrow](adapters.md)
- [Browser guide](browser.md)
- [Remote data](remote-data.md)
- [Platform support](platforms.md)
