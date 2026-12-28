# Native API reference

Complete public API reference for the native `duckdb` package (`pkg/duckdb`). Every type, function, parameter, return type, capability, default, and error string below matches the package source.

This project is experimental and pre-1.0 (`v0.2.1`). It is pinned to Blood 0.0.25 and DuckDB 2.0.1. The native client targets DuckDB's unstable v2 C API (`DUCKDB_V2_API_ALLOW_UNSTABLE`).

For a step-by-step walkthrough, see the [native guide](native-guide.md).

## Service, errors, and conventions

All native operations run inside `provide { duckdb.Engine }`. Raw FFI methods on `pub shareable extern service Engine` are private.

```blood
test "native api: minimal smoke query" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE sales(cents BIGINT)")?
        let _ = conn.exec_params("INSERT INTO sales VALUES (?), (?)", [.Int(250), .Int(500)])?
        assert conn.scalar_i64("SELECT sum(cents)::BIGINT FROM sales")? == 750
    }
}
```

| Type | Definition | Notes |
| --- | --- | --- |
| `duckdb.Engine` | `pub shareable extern service Engine` | Capability required by all native functions; all methods private. |
| `duckdb.Error` | `@derive(Show) pub struct Error { pub code: i32, pub message: str }` | Positive codes come from DuckDB ([duckdb_v2.h](../pkg/duckdb/src/duckdb/duckdb_v2.h)); negative codes indicate local failures. `message` is an owned Blood string. |
| `duckdb.ErrorKind` | `@derive(Copy, Eq, Show) pub enum ErrorKind { Busy, OutOfMemory, Connection, Io, Syntax, Binder, Catalog, Transaction, Constraint, Decode, InvalidInput, MissingExtension, NotImplemented, Configuration, Permission, Interrupt, Timeout, Closed, Cancelled, Usage, Fatal, Internal }` | Structured category returned by `Error.kind(e)`. SQL `error('...')` (`2001`) maps to `InvalidInput`, distinct from local driver `Usage` (`-2`). |
| `duckdb.ScriptError` | `@derive(Show) pub struct ScriptError { pub statement: u64, pub error: Error }` | Failure from `Connection.exec_script_indexed`, carrying the 1-based failing statement ordinal (or `0` for pre-parse/guard failures). |
| `duckdb.StatementKind` | `@derive(Copy, Eq, Show) pub enum StatementKind { Select, Insert, Update, Create, Delete, Prepare, Execute, Alter, Transaction, Copy, Explain, Drop, Pragma, Call, Set, Load, Attach, Detach, Multi, MergeInto, Other }` | Parsed SQL statement kind returned by `Connection.statement_kind(sql)`. |

| Local code | Meaning |
| --- | --- |
| `-1` | Local C bridge allocation failure (`ErrorKind.OutOfMemory`). |
| `-2` | Invalid argument, unsupported conversion or driver guard (`ErrorKind.Usage`). |
| `duckdb.CLOSED` (`-6`) | The pool is shut down (`ErrorKind.Closed`). |
| `duckdb.POOL_TIMEOUT` (`-7`) | No connection became free in time (`ErrorKind.Timeout`). |
| `duckdb.CANCELLED` (`-8`) | The task was cancelled while waiting (`ErrorKind.Cancelled`). |

`Error.kind(e: Error) -> ErrorKind` classifies DuckDB and local error codes without parsing diagnostic text. `Error.is_conflict(e: Error) -> bool` is true when another transaction changed the same data first (including under `SET errors_as_json = true`). Run the whole transaction again ([example](native-guide.md#retry-conflicts)). It is false for a duplicate key.

Local error mapping in `checked()`:
- Internal code `-5` with no native error (version mismatch at startup; must equal `v2.0.1`) maps to `code = -2`, `"Expected DuckDB v2.0.1. Check the linked library."`.
- Internal codes `-3`, `-9`, `-10`, `-11`, `-12`, `-13` map to `code = -2` with registration failure messages for core functions, JSON, Parquet, loadable extensions, HTTP extension support, and ICU.
- Any other non-zero code with no native error maps to `Error { code, message: "DuckDB call failed ($code)" }`.
- Otherwise, DuckDB's error text is copied into `message`.

## Open, configure, connect, and close

### Types

| Type | Definition |
| --- | --- |
| `duckdb.Database` | `pub struct Database` — owns an engine instance. Tasks can borrow it and connect. Close exactly once. |
| `duckdb.Connection` | `pub linear struct Connection` — owns one session; retains its database after `Database.close`. |
| `duckdb.Config` | `pub struct Config { pub threads: u64 = 0, pub external_threads: u64 = 0, pub async_threads: u64 = 0, pub memory_limit: str = "", pub read_only: bool = false, pub external_access: bool = true, pub autoinstall_extensions: bool = false, pub autoload_extensions: bool = false, pub allow_community_extensions: bool = false, pub allow_unsigned_extensions: bool = false, pub allow_persistent_secrets: bool = false, pub extension_directory: str = "", pub temp_directory: str = "", pub max_temp_directory_size: str = "", pub max_execution_time_ms: u64 = 0, pub disabled_filesystems: str = "", pub allowed_directories: Vec<str> = [], pub lock_configuration: bool = false }` |

`Config` mapping to DuckDB options: `threads`, `external_threads`, and `max_execution_time_ms` (`max_execution_time`) are set when nonzero; `async_threads = 0` bounds DuckDB's default to `min(threads, 4)` (or `4` when `threads == 0`) instead of `4 * cores`; `memory_limit`, `extension_directory`, `temp_directory`, and `max_temp_directory_size` are set when nonempty (before `enable_external_access` so disabling external access does not reject them); the six security booleans are always set; `read_only: true` passes the `read_only=true` attach option; post-attach options are applied in order: `allowed_directories` (as a typed `LIST<VARCHAR>` value), deferred `enable_external_access = false`, `disabled_filesystems`, and `lock_configuration`.

### Functions

| Signature | Needs / Fails | Behavior and exact errors |
| --- | --- | --- |
| `loadable_extensions_enabled() -> bool` | `Engine` / none | Reports whether runtime `INSTALL`/`LOAD` of external DuckDB extensions is available (true on dynamic-libc Linux, macOS, and Windows builds; false on fully static Linux glibc builds). |
| `open_memory() -> Database` | `Engine` / `Error` | Equivalent to `open(":memory:")`. |
| `open(path: str) -> Database` | `Engine` / `Error` | Equivalent to `open_with(path, Config {})`. |
| `open_read_only(path: str) -> Database` | `Engine` / `Error` | Equivalent to `open_with(path, Config { read_only: true, external_access: false })`. Fails without creating a database or WAL file if `path` does not exist. |
| `open_with(path: str, config: Config) -> Database` | `Engine` / `Error` | Opens or creates `path` with `config`. Validates all local strings before attaching. Errors: `"NUL in memory limit"`, `"NUL in extension directory"`, `"NUL in temp directory"`, `"NUL in max temp directory size"`, `"NUL in config option value"`, `"NUL in database path"`, `"Empty allowed directory"`, `"NUL in allowed directory"`, duplicate RW open of the same canonical path while any handle is alive, or read-only in-memory rejection from DuckDB. |
| `Database.connect(db: Database) -> Connection` | `Engine` / `Error` | Opens a session sharing committed state with other connections on `db`; settings and temp tables are per-connection. |
| `Database.close(move db: Database)` | `Engine` | Consumes and closes the database handle. Live connections keep the instance alive. |
| `Connection.close(move conn: Connection)` | `Engine` | Consumes and releases the connection. |

## SQL execution and result shapes

Only `exec_script` and `exec_script_indexed` execute multiple statements. Single-statement functions validate the full statement iterator before executing anything.

| Signature | Needs / Fails | Behavior and exact errors |
| --- | --- | --- |
| `Connection.exec(conn: Connection, sql: str) -> u64` | `Engine` / `Error` | Executes one statement, drains results, returns changed-row count. Errors: `"NUL in SQL"`, `"Expected one SQL statement"`, `"Multiple SQL statements are not allowed"`, `"Cannot issue transaction control inside tx"`. |
| `Connection.exec_params(conn: Connection, sql: str, params: [Value]) -> u64` | `Engine` / `Error` | Prepares, executes once with positional `params`, closes statement, returns changed-row count. |
| `Connection.exec_script(conn: Connection, sql: str)` | `Engine` / `Error` | Executes multiple statements sequentially with no implicit transaction. Inside `tx`, rejects transaction control wrappers before execution (`"Cannot issue transaction control inside tx"`). |
| `Connection.exec_script_indexed(conn: Connection, sql: str)` | `Engine` / `ScriptError` | Same sequential execution as `exec_script`, reporting the 1-based failing statement ordinal (or `0` for pre-parse/tx-guard failures). |
| `Connection.statement_kind(conn: Connection, sql: str) -> StatementKind` | `Engine` / `Error` | Classifies a single SQL statement using DuckDB's parser without executing it or invalidating an active transaction. Note: a `.Select` can still contain a writing CTE. |
| `Connection.scalar_i64(conn: Connection, sql: str) -> i64` | `Engine` / `Error` | Requires 1 row, 1 column, non-null `BIGINT` (no implicit cast). Errors: `"Expected one row, got none"`, `"Expected exactly one row"`, `"Expected exactly one column"`, `"Expected BIGINT"` (non-`BIGINT` type); `NULL::BIGINT` fails with DuckDB error `2001` (`ERROR_INPUT_INVALID`). |
| `Connection.scalar_i64_params(conn: Connection, sql: str, params: [Value]) -> i64` | `Engine` / `Error` | Parameterized `scalar_i64`. The statement's arity is checked, so a wrong number of parameters fails (`"Expected $expected bound parameter(s), got $supplied"`, for example `"Expected 1 bound parameter(s), got 0"`). The `"Expected $arity bound parameter(s), got 0"` message belongs to `Connection.query` and `Connection.scalar` called with an empty parameter list. |
| `Connection.scalar(conn: Connection, sql: str, params: [Value]) -> Value` | `Engine` / `Error` | Requires 1 row and 1 column of any supported type (`NULL` returns `.Null`). Errors: `"Expected exactly one column"`, `"Expected exactly one row"`. |
| `Connection.query(conn: Connection, sql: str, params: [Value]) -> Rows` | `Engine` / `Error` | Materializes all owned rows into `Rows { names: Vec<str>, rows: Vec<Vec<Value>> }`. |
| `Connection.is_transaction_control(conn: Connection, sql: str) -> bool` | `Engine` / `Error` | Uses DuckDB's parser without executing or invalidating an active transaction. Returns `true` for statement kind IDs `9`, `14`, or `17` (transaction control, `EXPLAIN`, `PRAGMA` wrappers). |
| `Connection.script_has_transaction_control(conn: Connection, sql: str) -> bool` | `Engine` / `Error` | Side-effect-free inspection across all statements in a script. |

Raw SQL calls without a parameter slice can refer to DuckDB session variables. Calls with a parameter slice (including `[]`) require every distinct binding key.

## Prepared statements and parameters

### Types

| Type | Definition |
| --- | --- |
| `duckdb.Statement` | `pub linear struct Statement` — retains its connection owner, environment, and parameter factory until closed. |
| `duckdb.NamedValue` | `pub struct NamedValue { pub name: str, pub value: Value }` — `name` omits the leading `$`; matching uses DuckDB ASCII case folding. |

### Functions

| Signature | Needs / Fails | Behavior and exact errors |
| --- | --- | --- |
| `Connection.prepare(conn: Connection, sql: str) -> Statement` | `Engine` / `Error` | Parses one statement and prepares it. Rejects transaction control/expanding wrappers with `"Cannot prepare transaction control SQL"`. |
| `Statement.close(move stmt: Statement)` | `Engine` | Consumes and frees the prepared statement. |
| `Statement.parameter_count(stmt: Statement) -> u64` | none | Distinct binding keys: each `?` is new; repeated `$1`/`$name` count once. |
| `Statement.reuses_plan(stmt: Statement) -> bool` | `Engine` / `Error` | Reports whether DuckDB caches the execution plan. |
| `Statement.exec(mut stmt: Statement, params: [Value]) -> u64` | `Engine` / `Error` | Executes once with positional parameters and returns changed-row count. |
| `Statement.exec_many(mut stmt: Statement, rows: [Vec<Value>]) -> u64` | `Engine` / `Error` | Executes once per parameter set; stops on first failure (wrap in `conn.tx` for atomicity). Error: `"Changed row count overflow"`. |
| `Statement.scalar_i64(mut stmt: Statement, params: [Value]) -> i64` | `Engine` / `Error` | Single non-null `BIGINT` cell. |
| `Statement.scalar(mut stmt: Statement, params: [Value]) -> Value` | `Engine` / `Error` | Single cell of any supported type (including `.Null`). |
| `Statement.query(mut stmt: Statement, params: [Value]) -> Rows` | `Engine` / `Error` | Materializes all owned rows. |
| `Statement.scan(mut stmt: Statement, params: [Value]) -> Cursor` | `Engine` / `Error` | Opens a live cursor (reserves the session; blocked inside `tx`). |
| `Statement.each_chunk(mut stmt: Statement, params: [Value], body: \|Cursor\| -> bool from { body } fails E)` | `Engine` / `Error, E` | Scoped chunk loop (usable inside `tx`). Returning `false` stops early; closes cursor on every exit. |
| `Statement.arrow_stream(mut stmt: Statement, params: [Value], batch_size: u64) -> ArrowStream` | `Engine` / `Error` | Opens a low-level Arrow stream (reserves the session; blocked inside `tx`). |
| `Statement.exec_named(mut stmt: Statement, params: [NamedValue]) -> u64` | `Engine` / `Error` | Named-parameter `exec`. |
| `Statement.scalar_i64_named(mut stmt: Statement, params: [NamedValue]) -> i64` | `Engine` / `Error` | Named-parameter `scalar_i64`. |
| `Statement.scalar_named(mut stmt: Statement, params: [NamedValue]) -> Value` | `Engine` / `Error` | Named-parameter `scalar`. |
| `Statement.query_named(mut stmt: Statement, params: [NamedValue]) -> Rows` | `Engine` / `Error` | Named-parameter `query`. |
| `Statement.scan_named(mut stmt: Statement, params: [NamedValue]) -> Cursor` | `Engine` / `Error` | Named-parameter `scan` (reserves the session; blocked inside `tx`). |

Binding validation errors (`code = -2`; tokens like `$expected`, `$supplied`, `$arity`, `$name`, `$col`, `$kind` are replaced with actual values at runtime—for example `"Expected 2 bound parameter(s), got 1"`):
- `"Expected $expected bound parameter(s), got $supplied"` (`prepared.blood`; `client.blood` uses `$arity` with `got 0`)
- `"Expected a nonempty parameter name without a prefix or NUL"`
- `"Duplicate parameter name"`
- `"Parameter nesting exceeds 64 levels"`
- `"Bind the active member and explicitly construct the UNION in SQL"`
- `"Expected one or more bits"`, `"Expected a sequence of zeros and ones"`
- `"Decimal value, precision or scale out of range"`
- `"DATE outside DuckDB range"` (`i32.MIN`)
- `"Time outside 00:00 to 24:00"` (`Time` outside `0..=86400000000`, `TimeNs` outside `0..=86400000000000`)
- `"Time or UTC offset out of range"` (`micros` outside `0..=86400000000` or `offset_seconds` outside `-57599..=57599`)
- `"Timestamp outside DuckDB's microsecond range"` (`TimestampS` outside `±9223372036854` or `TimestampMs` outside `±9223372036854775`, except `±i64.MAX` infinity sentinels)

For gapped numeric parameters such as `$1` and `$3`, bind `"1"` and `"3"` via the `*_named` methods.

## Exact values (`Value`, `HugeInt`, `MapEntry`)

### Helpers

| Type / Signature | Description |
| --- | --- |
| `duckdb.HugeInt` | `@derive(Copy, Eq, Show) pub struct HugeInt { pub lower: u64, pub upper: i64 }` — signed two's-complement 128-bit integer (returned by `sum(BIGINT)`). |
| `HugeInt.from_i64(x: i64) -> HugeInt` | Sign-extends `i64` to `HugeInt`. |
| `HugeInt.to_i64(x: HugeInt) -> Option<i64>` | Returns `.Some(i64)` when in range, else `.None`. |
| `HugeInt.to_bigint(x: HugeInt) -> std.bigint.BigInt` | Converts to arbitrary-precision `BigInt`. |
| `HugeInt.to_exact_text(x: HugeInt) -> str` | Exact base-10 string without floating-point rounding. |
| `Value.to_exact_text(v: Value) -> Option<str>` | Exact text for `.Bool`, `.Int`, `.UInt`, `.Text`, `.Bit`, `.HugeInt`, `.UHugeInt`, and `.Decimal` (preserving trailing fractional zeros for decimals); `.None` for other variants. |
| `duckdb.MapEntry` | `pub struct MapEntry { pub key: Value, pub value: Value }`. |

### `duckdb.Value` variants

| Variant | DuckDB mapping / notes |
| --- | --- |
| `Null` | SQL `NULL`. Untyped bound `NULL` defaults to `INTEGER`; cast explicitly when needed. |
| `Bool(bool)` | `BOOLEAN`. |
| `Int(i64)` | Signed integers up to 64 bits (binds as `BIGINT`). |
| `UInt(u64)` | Unsigned integers up to 64 bits (binds as `UBIGINT`). |
| `Real(f64)` | `FLOAT`, `DOUBLE` (binds as `DOUBLE`). |
| `Text(str)` | `VARCHAR` (preserves embedded NUL bytes). `ENUM` reads as `.Text` label. |
| `Bytes(Vec<u8>)` | `BLOB` (preserves embedded NUL bytes). |
| `Bit(str)` | `BIT` — literal nonempty sequence of `'0'` and `'1'`, including leading zeros. |
| `BigNum { negative: bool, magnitude: Vec<u8> }` | `BIGNUM` — canonical big-endian unsigned magnitude without leading zeros; zero is `[0]` with `negative: false`. |
| `HugeInt(HugeInt)` | `HUGEINT`. |
| `UHugeInt { upper: u64, lower: u64 }` | `UHUGEINT`. |
| `Decimal { unscaled: HugeInt, precision: u8, scale: u8 }` | `DECIMAL(precision, scale)` up to 38 digits (`unscaled * 10^(-scale)`). |
| `Uuid { upper: u64, lower: u64 }` | `UUID` in canonical display word order. |
| `Date(i32)` | Days since `1970-01-01` (retains infinity sentinels). |
| `Time(i64)` / `TimeNs(i64)` | Microseconds / nanoseconds from midnight (up to `24:00:00`). |
| `TimeTz { micros: i64, offset_seconds: i32 }` | `TIMETZ`. |
| `TimestampS(i64)` / `TimestampMs(i64)` / `Timestamp(i64)` / `TimestampNs(i64)` | Seconds / milliseconds / microseconds / nanoseconds from the Unix epoch (retains infinity sentinels). |
| `TimestampTz(i64)` / `TimestampTzNs(i64)` | Instant in microseconds / nanoseconds. |
| `Interval { months: i32, days: i32, micros: i64 }` | `INTERVAL`. |
| `List(Vec<Value>)` / `Array(Vec<Value>)` / `Tuple(Vec<Value>)` | `LIST`, fixed-size `ARRAY`, `TUPLE`. |
| `Struct(Vec<NamedValue>)` | `STRUCT`. |
| `Map(Vec<MapEntry>)` | `MAP`. |
| `Union(std.Box<NamedValue>)` | `UNION` (read-only on bind; bind active member and construct in SQL). |

Composite reads and binds support up to 64 nesting levels. Elements of lists/arrays and keys/values of maps must each have one exact type (including decimal precision and scale). Unsupported result types (such as `GEOMETRY` or `VARIANT`) fail with `"Unsupported column type $name at index $col. Use an explicit SQL cast."` or `"Unsupported DuckDB type id $kind. Use an explicit SQL cast."` (with runtime placeholders replaced, e.g. `"Unsupported column type GEOMETRY at index 0. Use an explicit SQL cast."`). Nested validation errors include `"Result nesting exceeds 64 levels"`, `"Unsupported nested type id $kind. Use an explicit SQL cast."`, `"Unsupported nested scalar type id $kind. Use an explicit SQL cast."`, `"Expected paired map children"`, `"Expected a union tag and value"`, `"Invalid union tag"`, `"Invalid UTF-8 in field name"`, `"Invalid UTF-8 in nested value"`, `"Expected a text representation"`, `"List or array elements, map keys and map values must each have one exact type, including decimal precision and scale"`, `"Empty or NUL-containing field name"`, `"Duplicate struct field name"`, `"Expected at least one struct field"`, `"Expected at least one fixed array element"`, `"Map keys cannot be NULL"`, and `"Expected a composite parameter"`.

## Cursors and chunk scanning

| Type | Definition |
| --- | --- |
| `duckdb.Rows` | `pub struct Rows { pub names: Vec<str>, pub rows: Vec<Vec<Value>> }` |
| `duckdb.Cursor` | `pub linear struct Cursor` — owns the active result and at most one chunk. |

| Signature | Needs / Fails | Behavior and exact errors |
| --- | --- | --- |
| `Connection.scan(conn: Connection, sql: str) -> Cursor` | `Engine` / `Error` | Executes one statement and returns a linear cursor (reserves the session; blocked inside `tx`). Only a `SELECT` streams. Any other statement finishes before `scan` returns. A `SELECT` with a writing CTE commits only when read to the end; closing it early rolls the write back. |
| `Connection.each_chunk(conn: Connection, sql: str, body: \|Cursor\| -> bool from { body } fails E)` | `Engine` / `Error, E` | Borrows one chunk at a time; `false` stops early; closes cursor on every exit. Usable inside `tx`. |
| `Cursor.next(mut c: Cursor) -> bool` | `Engine` / `Error` | Replaces current chunk; returns `false` at end. |
| `Cursor.row_count(c: Cursor) -> u64` | none | Rows in current chunk. |
| `Cursor.column_count(c: Cursor) -> u64` | none | Number of columns (available before first `next()?`). |
| `Cursor.column_name(c: Cursor, col: u64) -> str` | `Engine` / `Error` | Zero-based column name (available before `next()?` and on empty results). Errors: `"Column out of bounds"`, `"Invalid column name"`. |
| `Cursor.column_type(c: Cursor, col: u64) -> str` | `Engine` / `Error` | Full SQL type string (available before `next()?` and on empty results). Errors: `"Column out of bounds"`, `"Column type is too long"`, `"Invalid column type"`. |
| `Cursor.index_of(c: Cursor, name: str) -> u64` | `Engine` / `Error` | Case-sensitive lookup. Errors: `"Ambiguous column $name"`, `"Unknown column $name"`. |
| `Cursor.sum_i64(c: Cursor, col: u64) -> i64` | `Engine` / `Error` | Sums non-null `BIGINT` values in current chunk (`0` for all-null). Errors: `"BIGINT sum overflow"`, `"Expected a BIGINT column in an active chunk"`. |
| `Cursor.copy_i64(c: Cursor, col: u64, mut dest: [i64]) -> u64` | `Engine` / `Error` | Copies one non-null `BIGINT` column in one FFI call; returns `c.row_count()`. Errors: `"Destination is shorter than the chunk"`, `"Column contains NULL"`, `"Expected a BIGINT column in an active chunk"`. |
| `Cursor.value(c: Cursor, row: u64, col: u64) -> Value` | `Engine` / `Error` | Copies one cell as owned `Value`. Errors: `"Cell out of bounds"`, `"Invalid UTF-8"`. |
| `Cursor.collect(mut c: Cursor) -> Rows` | `Engine` / `Error` | Consumes remaining chunks into owned `Rows`. |
| `Cursor.finish(move c: Cursor) -> u64` | `Engine` / `Error` | Drains remaining chunks to completion (committing writing CTEs), closes the cursor, and returns the changed-row count. |
| `Cursor.close(move c: Cursor)` | `Engine` | Interrupts an unfinished streaming query so closing does not block on worker tasks, then releases the active result and session owner. |

## Transactions

| Signature | Needs / Fails | Behavior and exact errors |
| --- | --- | --- |
| `Connection.tx<T>(mut conn: Connection, body: \|Connection\| -> T from { body } fails E) -> T` | `Engine` / `Error, E` | Starts `BEGIN TRANSACTION`, reserves session, runs `body(conn)`, and commits. Rolls back on propagated error (preserving caller's error type). Poisons connection if cleanup rollback fails. Errors: `"DuckDB does not support nested transactions"`, `"Cannot start a transaction or return a live stream inside tx. Use each_chunk for scoped reads."`, `"Rollback failed. Close this connection and open another."`. |
| `Connection.rollback_if_active(conn: Connection)` | `Engine` / `Error` | Executes `ROLLBACK` and ignores only DuckDB code `6002` with message containing `"cannot rollback - no transaction is active"`. |

DuckDB accepts `COMMIT` on an aborted transaction and silently rolls it back. The driver therefore runs `SELECT 1` before every `COMMIT`, manual or in `tx`. If that fails, the call fails and the transaction is rolled back. An `EXPLAIN ANALYZE COMMIT` also fails then, but leaves the rollback to you. End an aborted transaction with a plain `ROLLBACK`, because `EXPLAIN ANALYZE ROLLBACK` fails too.

DuckDB 2.0.1 has no savepoints. Commit conflicts report code `6002` with message containing `"Failed to commit"` and leave the connection reusable. Scoped `each_chunk`, `query`, and `scalar` (including on `Statement`) work inside `tx`; live cursors and Arrow streams cannot be opened or returned inside `tx`.

## Describe, control, and extensions

### Types

| Type | Definition |
| --- | --- |
| `duckdb.Field` | `pub struct Field { pub name: str, pub sql_type: str }` |
| `duckdb.Description` | `pub struct Description { pub columns: Vec<Field>, pub parameters: Vec<Field> }` |
| `duckdb.Control` | `@derive(Copy) pub struct Control` — refers to a session without keeping it, or its file, open. Needs no close. |
| `duckdb.Progress` | `@derive(Copy) pub struct Progress { pub percentage: f64, pub processed: u64, pub total: u64 }` |

### Functions

| Signature | Needs / Fails | Behavior and exact errors |
| --- | --- | --- |
| `Connection.describe(conn: Connection, sql: str) -> Description` | `Engine` / `Error` | Binds one statement without executing. Errors: `"Cannot describe transaction control or expanding statements"`, `"Metadata field is too long"`, `"Invalid UTF-8 in schema"`, or DuckDB code `2005` on dynamic `PIVOT`. |
| `Connection.control(conn: Connection) -> Control` | `Engine` / `Error` | Creates a monitoring and cancellation reference to `conn`. Any task can use it. |
| `Control.progress(control: Control) -> Option<Progress>` | `Engine` / `Error` | Returns `.None` once stale, otherwise `.Some(Progress)`; only `percentage` is `-1` when unavailable. Enable `enable_progress_bar` for tracking. |
| `Control.interrupt(control: Control) -> bool` | `Engine` / `Error` | Interrupts the connection's current query and returns `true`, or returns `false` once stale. `BEGIN`, `COMMIT` and `ROLLBACK` run by `exec`, `exec_script` or `tx` always finish. `true` does not mean a query was running. |

A `Control` goes stale once its connection, and every statement, cursor, batch and stream made from that connection, has closed.

## Bulk column writes (`ColumnBatch` and `column_tree`)

### Types

| Type | Definition |
| --- | --- |
| `duckdb.ColumnType` | `@derive(Copy, Eq) pub enum ColumnType { Boolean, Int8, Int16, Int32, Int64, UInt8, UInt16, UInt32, UInt64, Float32, Float64, Text, Bytes, Date, Time, TimeNs, TimestampS, TimestampMs, Timestamp, TimestampNs, TimestampTz, TimestampTzNs, Decimal { precision: u8, scale: u8 } }` |
| `duckdb.ColumnNode` | `pub enum ColumnNode { Scalar(ColumnType), List, Array(u64), Struct(Vec<str>) }` — depth-first, parent-before-children layout. |
| `duckdb.ColumnBatch` | `pub linear struct ColumnBatch` — owns copied staged chunks; no input slices survive writes. |
| `duckdb.TableRef` | `pub struct TableRef { pub catalog: str = "", pub schema: str = "", pub table: str }` — optional catalog and schema qualifiers for `insert_columns_into` and `duckdb.arrow.append_into`. Each nonempty part is individually quoted. |

### Functions

| Signature | Needs / Fails | Behavior and exact errors |
| --- | --- | --- |
| `Connection.column_batch(conn: Connection, types: [ColumnType]) -> ColumnBatch` | `Engine` / `Error` | Flat schema of `1..65535` columns. Errors: `"Expected 1 to 65535 columns"`, `"Expected decimal precision in 1..38 and scale within precision"`. |
| `Connection.column_tree(conn: Connection, width: u64, nodes: [ColumnNode]) -> ColumnBatch` | `Engine` / `Error` | Nested schema (`width` = top-level columns, `1..65535` total nodes). Checks depth ≤64, fixed-array width product ≤16,384, expanded slots ≤65,535, and scalar decimal validity. Errors: `"Expected 1 to 65535 column nodes including all children"`, `"Empty or NUL-containing field name"`, `"Duplicate struct field name"`, `"Invalid column tree. Check the slot order, field counts, array widths and nesting depth."` (also returned for an invalid scalar `Decimal` inside `column_tree`). |
| `ColumnBatch.capacity(batch: ColumnBatch) -> u64` | none | Max rows per chunk. |
| `ColumnBatch.write_group(mut batch: ColumnBatch, slot: u64, count: u64, lengths: [u64], validity: [u8])` | `Engine` / `Error` | Writes parent slot before children (`slot` indexes the full `nodes` tree; only top-level names go to `insert_columns`). Lists supply one length per row (`0` for nulls, and `0` for lists under a null parent); arrays/structs pass empty lengths. A null struct or fixed array still occupies its child slots and masks descendants. Validity is LSB-first. Child positions ≤33,554,432 are enforced here (exceeding returns `"Invalid write to column $col..."`). |
| `ColumnBatch.write_i64(mut batch: ColumnBatch, col: u64, values: [i64])` | `Engine` / `Error` | Copies non-null `Int64` column. |
| `ColumnBatch.write_f64(mut batch: ColumnBatch, col: u64, values: [f64])` | `Engine` / `Error` | Copies non-null `Float64` column. |
| `ColumnBatch.write_text(mut batch: ColumnBatch, col: u64, values: [str])` | `Engine` / `Error` | Copies non-null `Text` column. Errors: `"Invalid text column length"`, `"Text value exceeds DuckDB's size limit"`. |
| `ColumnBatch.write_buffers(mut batch: ColumnBatch, col: u64, kind: ColumnType, count: u64, values: [u8], offset: u64, validity: [u8], bit_offset: u64)` | `Engine` / `Error` | Copies little-endian scalar/temporal/decimal/boolean buffers. Booleans are LSB-first bit-packed with `offset` in bits; decimals are always 16-byte signed little-endian unscaled integers regardless of precision (narrowed after validation); temporal units follow `duckdb.Value` (dates 32-bit days, times/timestamps 64-bit). Validity is a separate LSB-first bitmap with `bit_offset`; empty `validity` marks all valid. |
| `ColumnBatch.write_binary(mut batch: ColumnBatch, col: u64, kind: ColumnType, count: u64, offsets: [u8], large: bool, offset: u64, data: [u8], validity: [u8], bit_offset: u64)` | `Engine` / `Error` | Copies `.Text` or `.Bytes` from signed 32-bit (`large = false`) or 64-bit (`large = true`) little-endian offsets (`count + 1` offsets) plus payload and validity. Offsets must be monotonic, nonnegative, and within payload (invalid/negative offsets are rejected). Text is UTF-8 validated including after embedded NUL bytes. |
| `Connection.insert_columns(conn: Connection, table: str, names: [str], mut batch: ColumnBatch) -> u64` | `Engine` / `Error` | Equivalent to `insert_columns_into(TableRef { table }, names, mut batch)`. Executes one `INSERT INTO "table" (...) SELECT * FROM __blood_input`. Pre-bind validation failures leave `batch` reusable; once binding succeeds, `batch` is sealed until `ColumnBatch.reset` is called (even if SQL execution later fails). Errors: `"Column batch belongs to a different connection"`, `"Column names must match the batch width"`, `"Column batch incomplete or already inserted"`, `"Expected a nonempty identifier without NUL"`. |
| `Connection.insert_columns_into(conn: Connection, target: TableRef, names: [str], mut batch: ColumnBatch) -> u64` | `Engine` / `Error` | Schema- and catalog-qualified bulk insert (`"catalog"."schema"."table"`), passing explicit column names to the internal collection. |
| `ColumnBatch.reset(mut batch: ColumnBatch)` | `Engine` / `Error` | Clears staged rows and unseals the batch so the same schema and collection can be reused across multiple bulk inserts without recreating the batch. |
| `ColumnBatch.close(move batch: ColumnBatch)` | `Engine` | Frees staged buffers and releases session owner. |

Generic write failure message: `"Invalid write to column $col. Check values, type, order, length, offsets and batch state."`.

## Low-level `ArrowStream`

For most Arrow workflows, use the [Arrow adapter](adapters.md) (`duckdb.arrow`).

### Types

| Type | Definition |
| --- | --- |
| `duckdb.ArrowStream` | `pub linear struct ArrowStream` — reserves the session until closed. |
| `duckdb.ArrowPart` | `@derive(Copy) pub enum ArrowPart { Name, Format, Validity, Values, Data }` |
| `duckdb.ARROW_DICTIONARY` | `pub const ARROW_DICTIONARY: u64 = std.u64.MAX` — path segment for dictionary values. |
| `duckdb.ArrowField` | `pub struct ArrowField { pub name: str, pub format: str, pub children: u64, pub dictionary: bool, pub ordered: bool, pub nullable: bool }` |

### Functions

| Signature | Needs / Fails | Behavior and exact errors |
| --- | --- | --- |
| `Connection.arrow_stream(conn: Connection, sql: str, batch_size: u64) -> ArrowStream` | `Engine` / `Error` | Opens a stream (`batch_size = 0` uses DuckDB's default of 131,072 rows). Blocked inside `tx`. |
| `Statement.arrow_stream(mut stmt: Statement, params: [Value], batch_size: u64) -> ArrowStream` | `Engine` / `Error` | Prepared stream. Blocked inside `tx`. |
| `ArrowStream.column_count(s: ArrowStream) -> u64` | none | Number of top-level columns. |
| `ArrowStream.advance(mut s: ArrowStream) -> u64` | `Engine` / `Error` | Fetches next batch; returns row count (`0` means end of stream). |
| `ArrowStream.field(s: ArrowStream, path: [u64]) -> ArrowField` | `Engine` / `Error` | Schema metadata at `path`. Errors: `"Unsupported Arrow field or extension metadata"`, `"Invalid Arrow field name"`, `"Invalid Arrow format"`. |
| `ArrowStream.length(s: ArrowStream, path: [u64]) -> u64` | `Engine` / `Error` | Element count at `path`. Error: `"Invalid Arrow child layout or length"`. |
| `ArrowStream.with_buffers<T>(s: ArrowStream, path: [u64], body: \|[u8], [u8], [u8]\| -> T from {}) -> T` | `Engine` / `Error` | Borrows `(validity, values, data)` synchronously and must return an owned value; the result cannot borrow these slices or the closure's captures. Errors: `"Invalid or unsupported Arrow buffer layout"`, `"Missing Arrow buffer callback"`. |
| `ArrowStream.copy_part(s: ArrowStream, col: u64, part: ArrowPart) -> std.bytes.Bytes` | `Engine` / `Error` | Copies one part at top-level column `col`. |
| `ArrowStream.copy_path(s: ArrowStream, path: [u64], part: ArrowPart) -> std.bytes.Bytes` | `Engine` / `Error` | Copies one part at `path` into owned `Bytes`. Errors: `"Unsupported Arrow layout"`, `"Arrow buffer size changed"`. |
| `ArrowStream.close(move s: ArrowStream)` | `Engine` | Interrupts an unfinished streaming Arrow query before destroying the result, then releases the native stream and session owner. |

## Pools

Task guide: [share a pool](native-guide.md#share-a-pool).

| Type | Definition |
| --- | --- |
| `duckdb.Pool` | `pub struct Pool` — owns a database and limits its connections. Tasks can borrow it. Close each handle exactly once. |
| `duckdb.PoolConfig` | `pub struct PoolConfig { pub max_connections: u64 = 8, pub acquire_timeout_ms: u64 = 5000 }` — checkouts that can run at once (`1..65536`), and the longest wait for one (`0` fails at once). |
| `duckdb.PoolStats` | `@derive(Copy) pub struct PoolStats { pub in_use: u64, pub opened: u64 }` — checkouts holding an open connection now, and connections opened successfully so far. |

| Signature | Needs / Fails | Behavior and exact errors |
| --- | --- | --- |
| `Pool.open(path: str, config: PoolConfig) -> Pool` | `Engine` / `Error` | Opens `path` with the default `Config`. |
| `Pool.open_with(path: str, db_config: Config, config: PoolConfig) -> Pool` | `Engine` / `Error` | Opens `path` with `db_config` and wraps it in a pool. |
| `Pool.open_read_only(path: str, config: PoolConfig) -> Pool` | `Engine` / `Error` | Opens an existing `path` with `open_read_only` (`read_only: true`, `external_access: false`) and wraps it in a pool. |
| `Pool.new(move db: Database, config: PoolConfig) -> Pool` | `Engine` / `Error` | Takes over an open database, for example `Pool.new(duckdb.open_with(path, db_config)?, config)?`. Closes it even on failure. Error: `"Expected max_connections in 1..65536"`. |
| `Pool.with<T>(pool: Pool, body: \|mut Connection\| -> T from { body } fails E) -> T` | `Engine` / `Error, E` | Runs `body` with a new session, closes it and forwards failures. `T` cannot be linear. Errors: `POOL_TIMEOUT`, `CLOSED`, `CANCELLED`, `"The checkout body replaced its connection"`, `"The checkout ended with an open transaction, which was rolled back"`, `"The checkout ended with an open cursor or stream, which was stopped"`, `"Close the statements, cursors, batches and streams of this connection before using it on another thread."` |
| `Pool.share(pool: Pool) -> Pool` | none | Another handle, for a task that outlives the scope. |
| `Pool.stats(pool: Pool) -> PoolStats` | none | Current counts. |
| `Pool.shutdown(pool: Pool)` | `Engine` | Refuses new checkouts, fails waiting ones and lets running ones finish. Does not wait. |
| `Pool.shutdown_and_wait(pool: Pool)` | `Engine` / `Error` | Calls `Pool.shutdown(pool)` and blocks until the pool's database handle and all active checkouts have closed. Fails with `CANCELLED` if the calling scope is cancelled before draining finishes. |
| `Pool.close(move pool: Pool)` | `Engine` | Releases a handle. The last one shuts the pool down. |

Checkouts share database-wide state: `ATTACH`, secrets, extensions and global settings. Plain `SET` changes a setting for everyone if DuckDB keeps it globally: `default_order`, `default_null_order`, `threads`, `memory_limit`, `preserve_insertion_order`, `temp_directory` and others. A pool does not isolate untrusted SQL. A `SELECT` cursor or stream kept past its checkout is stopped, and its transaction ends with the checkout. Later reads fail or report the end early. If another thread holds it, the transaction and its locks last until that thread closes it. Like a kept statement or batch, it still holds that session open beyond `max_connections` until closed. A trap that a host survives behind an `@export` boundary loses the checkout's slot and connection until the process exits, and can keep a database file locked.

## Ownership and concurrency matrix

| Rule | Guarantee |
| --- | --- |
| Linear handles | `Database`, `Pool`, `Connection`, `Statement`, `Cursor`, `ColumnBatch`, and `ArrowStream` must each be closed exactly once. |
| Session retention | `Connection` keeps `Database` alive. `Statement`, `Cursor`, `ColumnBatch`, and `ArrowStream` retain connection owner and environment until closed. A file remains open/locked until the last of these handles closes. A `Control` retains nothing. |
| Duplicate opens | Canonical-path duplicate opens of the same file fail while any handle is alive. |
| Parallel tasks | `fork`, `all` and `par_map` can borrow a `Database` or a `Pool`, and copy a `Control`. Give each task its own `Connection`. The compiler refuses to share any other handle. |
| Moving a connection | A `Connection` can move to another task through a `std.sync.Channel`. Close the statements, cursors, batches and streams made from it first. Until then running, preparing or parsing SQL on another thread fails with `"Close the statements, cursors, batches and streams of this connection before using it on another thread."` Those four handles never leave the thread that created them. |
| Concurrency | One active result per connection. A `Control` in another task can monitor or interrupt it. |
| Profiling switches | Use `CALL disable_profiling()`, not `SELECT * FROM disable_profiling()`. DuckDB can still be running the `SELECT` form when the next call reads that setting. |
| Not provided | No async scheduling, custom SQL functions, or savepoints. |

## Next

- [Native guide](native-guide.md)
- [Adapters: Blood SQL and Arrow](adapters.md)
- [Errors and troubleshooting](errors.md)
- [Platform support](platforms.md)
