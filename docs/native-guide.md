# Native guide

A step-by-step tutorial for Blood developers using the native `duckdb` package. It covers file databases, configuration, SQL execution shapes, prepared statements, transactions, columnar inserts, chunked scans, Parquet/CSV/JSON files, progress and cancellation, parallel queries, and error handling.

This project is experimental and pre-1.0 (`v0.2.1`). It is pinned to Blood 0.0.25 and DuckDB 2.0.1.

**What you need:** Blood 0.0.25 and the native `duckdb` package installed with `allow_ffi: true`. For platform prerequisites and installation commands, see the [quickstart](../examples/quickstart/README.md). Driver functions require the `duckdb.Engine` capability and report failures with `duckdb.Error`. Provide `duckdb.Engine` at your application or test boundary.

## Open and reopen a file database

Use `duckdb.open_memory()?` for a fresh in-memory database, or `duckdb.open(path)?` to open or create a database file. Call `db.connect()?` to create a connection.

`Database`, `Pool`, `Connection`, `Statement`, `Cursor`, `ColumnBatch`, and `ArrowStream` are linear handles. Close each one exactly once with `defer ...close(move handle)` immediately after opening it so cleanup runs on early returns and errors.

A few lifetime rules apply across your application:

- Open each database file once. Tasks can borrow `db`, and each opens its own connection with `db.connect()?` ([parallel queries](#run-queries-in-parallel)). Multiple connections share committed state and keep separate settings and temporary tables.
- While any handle to a database file is open, the shared engine environment rejects a second open of the same canonical path. Avoid hard links, bind mounts, and other aliases to the same file.
- A `Connection` keeps its `Database` alive after `Database.close`. Statements, cursors, Arrow streams, and column batches also retain the session they need until closed. A `Control` retains nothing.
- A path containing a NUL byte fails with error code `-2` and `"NUL in database path"`.

```blood
test "native guide: open, write, close, and reopen a file database" {
    provide { duckdb.Engine, std.sys.SystemEnv, std.sys.SystemFs } {
        let tmp = std.r#test.TempDir.with_prefix("duckdb-native-open")?
        defer std.r#test.TempDir.close_quiet(move tmp)
        let path = std.path.join(std.r#test.TempDir.path(tmp), "shop.duckdb")

        {
            let db = duckdb.open(path)?
            defer duckdb.Database.close(move db)
            let conn = db.connect()?
            defer duckdb.Connection.close(move conn)
            let _ = conn.exec("CREATE TABLE items(id BIGINT, name VARCHAR)")?
            let _ = conn.exec_params(
                "INSERT INTO items VALUES (?, ?)",
                [.Int(1), .Text("notebook")]
            )?
            let duplicate = try duckdb.open(path)
            match duplicate {
                .Ok(extra) => {
                    duckdb.Database.close(move extra)
                    assert false
                }
                .Err(_) => {}
            }
        }

        let reopened = duckdb.open(path)?
        defer duckdb.Database.close(move reopened)
        let conn = reopened.connect()?
        defer duckdb.Connection.close(move conn)
        assert conn.scalar_i64("SELECT count(*) FROM items")? == 1
    }
}
```

## Configure a database with open_with

Use `duckdb.open_with(path, config)?` to pass a `duckdb.Config` struct when creating an instance. Pass `":memory:"` for an in-memory database or a file path for persistent storage.

| Field | Type | Default | Effect |
| --- | --- | --- | --- |
| `threads` | `u64` | `0` | Leave worker thread count to DuckDB when `0`; otherwise set `threads`. |
| `external_threads` | `u64` | `0` | Leave external thread count to DuckDB when `0`; otherwise set `external_threads`. |
| `async_threads` | `u64` | `0` | Background I/O worker count. When `0`, bounds DuckDB's default to `min(threads, 4)` (or `4` when `threads == 0`) instead of `4 * cores`. |
| `memory_limit` | `str` | `""` | Use DuckDB's default buffer manager limit when empty; otherwise set `memory_limit` (for example `"256MB"`). NUL fails with `"NUL in memory limit"`. |
| `read_only` | `bool` | `false` | Protect the initially attached, existing database file against writes. |
| `external_access` | `bool` | `true` | Set `enable_external_access`, controlling external file reads, writes, and attachments. |
| `autoinstall_extensions` | `bool` | `false` | Set `autoinstall_known_extensions`. Automatic installation is off by default. |
| `autoload_extensions` | `bool` | `false` | Set `autoload_known_extensions`. Automatic loading is off by default. |
| `allow_community_extensions` | `bool` | `false` | Set `allow_community_extensions`. Community extensions are off by default. |
| `allow_unsigned_extensions` | `bool` | `false` | Set `allow_unsigned_extensions`. Unsigned extensions are off by default. |
| `allow_persistent_secrets` | `bool` | `false` | Set `allow_persistent_secrets`. Persistent secret storage is off by default. |
| `extension_directory` / `temp_directory` / `max_temp_directory_size` | `str` | `""` | Set the corresponding DuckDB directory/size option when nonempty. |
| `max_execution_time_ms` | `u64` | `0` | Set `max_execution_time` (milliseconds) when nonzero. |
| `disabled_filesystems` | `str` | `""` | Comma-separated filesystem names passed to `disabled_filesystems` after attach. |
| `allowed_directories` | `Vec<str>` | `[]` | Allowlisted directories applied before disabling `enable_external_access`. |
| `lock_configuration` | `bool` | `false` | Lock configuration against later `SET` statements after opening. |

Keep these limits in mind:

- `read_only: true` alone protects the attached database file, but still allows temporary tables, file exports, and other attachments when `external_access` is `true`. Use `duckdb.open_read_only(path)?` to set both `read_only: true` and `external_access: false` (and fail without creating a `.duckdb` or `.wal` file if `path` is missing).
- DuckDB rejects a read-only in-memory database.
- `memory_limit` does not cap total process memory or owned Blood allocations.
- Disabling `external_access` restricts engine file operations, not arbitrary SQL safety. Keep SQL trusted, bind parameters, and isolate untrusted workloads at the process level.

```blood
test "native guide: configure read-only and external access with open_with" {
    provide { duckdb.Engine, std.sys.SystemEnv, std.sys.SystemFs } {
        let tmp = std.r#test.TempDir.with_prefix("duckdb-native-config")?
        defer std.r#test.TempDir.close_quiet(move tmp)
        let path = std.path.join(std.r#test.TempDir.path(tmp), "config.duckdb")

        {
            let seed = duckdb.open(path)?
            defer duckdb.Database.close(move seed)
            let conn = seed.connect()?
            defer duckdb.Connection.close(move conn)
            let _ = conn.exec("CREATE TABLE sales AS SELECT 250::BIGINT AS cents")?
        }

        let db = duckdb.open_with(path, duckdb.Config {
            threads: 1,
            memory_limit: "256MB",
            read_only: true,
            external_access: false,
        })?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        assert conn.scalar_i64("SELECT current_setting('threads')::BIGINT")? == 1
        assert conn.scalar("SELECT current_setting('enable_external_access')", [])? is .Bool(false)
        assert conn.scalar("SELECT current_setting('autoinstall_known_extensions')", [])? is .Bool(false)
        assert (try conn.exec("DELETE FROM sales")) is .Err(_)
        assert conn.scalar_i64("SELECT cents FROM sales")? == 250
    }
}
```

## Run SQL and choose a result shape

Pick the execution method that matches the result you expect. See [exact values](native-api.md#exact-values-value-hugeint-mapentry) for how DuckDB types map to Blood values.

| Method | Returns | Behavior |
| --- | --- | --- |
| `conn.exec(sql)` | `u64` | Executes one statement to completion, drains results, and returns the changed-row count. |
| `conn.exec_params(sql, params)` | `u64` | Executes one parameterized statement and returns the changed-row count. |
| `conn.exec_script(sql)` / `conn.exec_script_indexed(sql)` | unit | Executes multiple statements sequentially with no implicit transaction; `exec_script_indexed` fails with `ScriptError { statement, error }` giving the 1-based failing statement ordinal. |
| `conn.statement_kind(sql)` | `duckdb.StatementKind` | Classifies a single SQL statement using DuckDB's parser without executing it. |
| `conn.scalar_i64(sql)` / `conn.scalar_i64_params(sql, params)` | `i64` | Requires one row and one non-null `BIGINT` column. Performs no implicit casts. |
| `conn.scalar(sql, params)` | `duckdb.Value` | Requires one row and one column of any supported type, including SQL `NULL` as `.Null`. |
| `conn.query(sql, params)` | `duckdb.Rows` | Materializes all owned rows into `Rows { names: Vec<str>, rows: Vec<Vec<Value>> }`. |
| `conn.each_chunk(sql) { c => ... }` | unit | Borrows one `Cursor` chunk at a time and closes it automatically on exit or error. |
| `conn.scan(sql)` | `duckdb.Cursor` | Returns an owned linear `Cursor` for explicit chunk-by-chunk reading. |
| `conn.describe(sql)` | `duckdb.Description` | Binds one statement without executing and returns `columns` and `parameters` (`Field { name, sql_type }`). |
| `conn.prepare(sql)` | `duckdb.Statement` | Compiles a reusable statement for positional or named parameters. |

Important rules:

- Only `exec_script` and `exec_script_indexed` accept multiple SQL statements. Single-statement calls enforce `"Expected one SQL statement"` and `"Multiple SQL statements are not allowed"` before executing anything.
- A NUL byte in SQL fails with `"NUL in SQL"`.
- DuckDB returns `HUGEINT` for `sum(BIGINT)`. Use `scalar` for exact wide values, or cast explicitly (`sum(cents)::BIGINT`) when the value fits in `i64`.
- `scalar_i64` rejects empty results, multiple rows, or multiple columns with `"Expected one row, got none"`, `"Expected exactly one row"`, or `"Expected exactly one column"`. Non-`BIGINT` logical types fail with `"Expected BIGINT"`; a `NULL::BIGINT` passes the type check and fails with DuckDB's positive error code `2001` (`ERROR_INPUT_INVALID`).
- Calls that take a parameter slice require every distinct binding key, even when you pass `[]`. Raw SQL calls without a parameter slice can refer to DuckDB session variables.

```blood
test "native guide: choose between exec, scalar, query, and scan" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let _ = conn.exec("CREATE TABLE orders(id BIGINT, note VARCHAR)")?
        let changed = conn.exec_params(
            "INSERT INTO orders VALUES (?, ?), (?, ?)",
            [.Int(1), .Text("pen"), .Int(2), .Null]
        )?
        assert changed == 2

        assert conn.scalar_i64("SELECT count(*) FROM orders")? == 2
        assert conn.scalar("SELECT note FROM orders WHERE id = 2", [])? is .Null

        let rows = conn.query("SELECT id, note FROM orders ORDER BY id", [])?
        assert rows.names[0] == "id"
        assert rows.rows.len() == 2
        if rows.rows[0][1] is .Text(s) {
            assert s == "pen"
        } else {
            assert false
        }

        let cursor = conn.scan("SELECT id FROM orders ORDER BY id")?
        defer duckdb.Cursor.close(move cursor)
        let seen: i64 = 0
        while cursor.next()? {
            seen += cursor.sum_i64(0)?
        }
        assert seen == 3
    }
}
```

## Reuse prepared statements and parameters

Call `conn.prepare(sql)?` to compile a statement once and execute it multiple times. Close it with `defer duckdb.Statement.close(move stmt)`.

- `stmt.parameter_count()` counts distinct binding keys. Each `?` creates a new positional key. Repeated `$1` or `$name` references count once.
- `stmt.reuses_plan()?` reports whether DuckDB caches the execution plan. Some plans rebind on every execution.
- Positional methods: `exec`, `exec_many`, `scalar_i64`, `scalar`, `query`, `scan`, `each_chunk`, `arrow_stream`.
- Named methods: `exec_named`, `scalar_i64_named`, `scalar_named`, `query_named`, `scan_named`, taking `[duckdb.NamedValue]` (`NamedValue { name: str, value: Value }`).

Parameter binding rules:

- Omit the leading `$` from `NamedValue.name`. DuckDB matches names using ASCII case folding. Duplicate names fail with `"Duplicate parameter name"`. Empty, `$`-prefixed, or NUL-containing names fail with `"Expected a nonempty parameter name without a prefix or NUL"`.
- For gapped numeric keys such as `$1` and `$3`, bind `"1"` and `"3"` with the named methods.
- Missing bindings never fall back to DuckDB session variables. Wrong arity fails with `"Expected $expected bound parameter(s), got $supplied"` (`code = -2`; placeholders are replaced at runtime, for example `"Expected 2 bound parameter(s), got 1"`).
- `stmt.exec_many(rows)` executes once per parameter set, stops on the first failure, and is not atomic by itself. Wrap it in `conn.tx` for atomicity. Overflowing the total changed-row count fails with `"Changed row count overflow"`.
- Preparing transaction control, `EXPLAIN`, or `PRAGMA` wrapper statements (such as `IMPORT DATABASE`) fails with `"Cannot prepare transaction control SQL"`. DuckDB may classify assignments such as `PRAGMA threads=1` as settings rather than wrappers and allow them.

```blood
test "native guide: prepared statements with positional, named, and exec_many" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE ledger(cents BIGINT)")?

        let insert = conn.prepare("INSERT INTO ledger VALUES (?)")?
        defer duckdb.Statement.close(move insert)
        let batch: Vec<Vec<duckdb.Value>> = [[.Int(100)], [.Int(250)], [.Int(50)]]
        assert insert.exec_many(batch.view_of())? == 3

        let by_pos = conn.prepare(r"SELECT $1::BIGINT + $1::BIGINT")?
        defer duckdb.Statement.close(move by_pos)
        assert by_pos.parameter_count() == 1
        let _ = by_pos.reuses_plan()?
        assert by_pos.scalar_i64([.Int(21)])? == 42

        let by_name = conn.prepare(r"SELECT $amount::BIGINT + $AMOUNT::BIGINT")?
        defer duckdb.Statement.close(move by_name)
        assert by_name.parameter_count() == 1
        assert by_name.scalar_i64_named([
            duckdb.NamedValue { name: "amount", value: .Int(200) }
        ])? == 400
        assert conn.scalar_i64("SELECT sum(cents)::BIGINT FROM ledger")? == 400
    }
}
```

## Group writes in transactions

Use `conn.tx` to wrap writes and checks in an atomic transaction. It runs `BEGIN TRANSACTION`, commits on normal return (including early `return`), and rolls back on any error propagated with `?` or application error (`fail`), preserving your error type.

Because DuckDB can accept `COMMIT` on an aborted transaction and silently roll it back, the driver probes the session with `SELECT 1` before every `COMMIT`, manual or in `tx`, and fails if the transaction is aborted. If rollback itself fails during cleanup, `tx` preserves the primary error and poisons the connection: later operations fail with `"Rollback failed. Close this connection and open another."`.

| Operation inside `conn.tx` | Allowed? | Notes |
| --- | --- | --- |
| `tx.exec`, `tx.exec_params`, `tx.scalar`, `tx.scalar_i64`, `tx.query` | Yes | Single statements on the guarded connection. |
| `tx.prepare`, `stmt.exec`, `stmt.exec_many`, `stmt.query`, `stmt.scalar` | Yes | Results close before returning. |
| `tx.each_chunk`, `stmt.each_chunk` | Yes | Scoped reads close their cursor on every exit. |
| Nested `conn.tx` | No | Fails with `"DuckDB does not support nested transactions"`. |
| `scan`, `Statement.scan`, `arrow_stream`, `Statement.arrow_stream`, `duckdb.arrow.query`, `duckdb.arrow.query_prepared` | No | Reserves the session; fails with `"Cannot start a transaction or return a live stream inside tx. Use each_chunk for scoped reads."`. |
| Transaction control, `EXPLAIN`, `PRAGMA` wrappers (including `IMPORT DATABASE`) | No | Fails with `"Cannot issue transaction control inside tx"`. |

Additional rules:

- An already-open `Cursor` or `ArrowStream` of an unfinished `SELECT` blocks starting `conn.tx` until it is closed.
- DuckDB 2.0.1 has no savepoints. `CHECKPOINT` flushes storage and cannot undo part of a transaction.
- DuckDB's parser classifies assignments such as `PRAGMA threads=1` as settings rather than `PRAGMA` wrappers.
- Do not mix manual `BEGIN` / `COMMIT` with `conn.tx`. If a manual transaction is aborted, call `conn.rollback_if_active()?` before reusing the connection. (`rollback_if_active` ignores only code `6002` when the message contains `"cannot rollback - no transaction is active"`.)
- Outside `conn.tx`, `exec_script` runs statements sequentially and may partially commit.

```blood
test "native guide: atomic writes, scoped reads, and rollback with tx" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE balance(cents BIGINT)")?

        let inserted = conn.tx { tx: duckdb.Connection =>
            let stmt = tx.prepare("INSERT INTO balance VALUES (?)")?
            defer duckdb.Statement.close(move stmt)
            let rows: Vec<Vec<duckdb.Value>> = [[.Int(300)], [.Int(450)]]
            let count = stmt.exec_many(rows.view_of())?

            let total: i64 = 0
            tx.each_chunk("SELECT cents FROM balance") { c: duckdb.Cursor =>
                total += c.sum_i64(0)?
                true
            }?
            assert total == 750
            let blocked = try tx.scan("SELECT cents FROM balance")
            match blocked {
                .Ok(c) => {
                    duckdb.Cursor.close(move c)
                    assert false
                }
                .Err(_) => {}
            }
            assert (try tx.exec("BEGIN TRANSACTION")) is .Err(_)
            count
        }?
        assert inserted == 2

        let failed: Result<u64, duckdb.Error> = try conn.tx { tx: duckdb.Connection =>
            let _ = tx.exec("INSERT INTO balance VALUES (999)")?
            tx.exec("INSERT INTO missing_table VALUES (1)")?
        }
        assert failed is .Err(_)
        assert conn.scalar_i64("SELECT count(*) FROM balance")? == 2
    }
}
```

## Insert columns

```blood
test "insert column slices as one statement" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE quotes(id BIGINT, price DOUBLE, item VARCHAR)")?
        let batch = conn.column_batch([.Int64, .Float64, .Text])?
        defer duckdb.ColumnBatch.close(move batch)
        batch.write_i64(0, [1, 2, 3])?
        batch.write_f64(1, [2.5, 3.0, 4.25])?
        batch.write_text(2, ["apple", "pear", "plum"])?
        assert conn.insert_columns("quotes", ["id", "price", "item"], mut batch)? == 3
    }
}
```

`exec_many` performs one prepared execution per parameter set and stops on the first failure. For larger inputs, `ColumnBatch` stages copied chunks for one atomic insert. Write every column in order with the same number of rows, up to `batch.capacity()`, then repeat for each chunk. Binding seals the batch, even if execution later fails; call `batch.reset()?` to clear and reuse the same batch across multiple inserts, or close it after use. Each table or column name in `insert_columns` is one literal identifier (a dot is part of the name). To target a specific schema or attached catalog, use `conn.insert_columns_into(duckdb.TableRef { catalog: ..., schema: "raw", table: "quotes" }, names, mut batch)?`.

- `write_buffers` accepts 8–64-bit signed and unsigned integers, 32/64-bit floats, booleans, dates, times, timestamps and decimals. Use little-endian bytes with offsets in elements. Dates are 32-bit days, times and timestamps use the 64-bit units from the matching native value type. Decimal input always uses a signed, unscaled 128-bit integer. The writer validates precision before narrowing to DuckDB's storage width.
- `write_binary` accepts `.Text` or `.Bytes`. Pass the offsets buffer, the large-offset flag, a starting offset index, the payload and the validity bitmap and bit offset. Ordinary offsets are signed 32-bit little-endian integers, large offsets are 64-bit. Include one extra offset for the end. Text requires valid UTF-8, including after embedded NUL bytes.
- Boolean and validity buffers use least-significant-bit-first bitmaps with independent offsets in bits. An empty validity slice means every value is valid. For sliced values the offset into the validity bitmap may differ from the offset into the data.

To bound staging memory, split a large stream into batches and wrap the sequence in `conn.tx` for atomicity. Prefer `COPY` or `INSERT ... SELECT` when DuckDB can read the source directly.

### Insert a nested column

For lists, arrays and structs, `conn.column_tree(width, nodes)?` returns the same `ColumnBatch`. The width counts top-level columns. List all nodes in depth-first order, parent before children. Each write uses the node’s slot index. Only top-level names go to `insert_columns`.

```blood
test "insert a list column and distinguish empty from null" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE samples(id BIGINT, readings BIGINT[])")?
        let batch = conn.column_tree(2, [.Scalar(.Int64), .List, .Scalar(.Int64)])?
        defer duckdb.ColumnBatch.close(move batch)
        batch.write_i64(0, [1, 2, 3])?
        batch.write_group(1, 3, [2, 0, 0], [3])?
        batch.write_i64(2, [10, 20])?
        assert conn.insert_columns("samples", ["id", "readings"], mut batch)? == 3
        assert conn.scalar_i64("SELECT id FROM samples WHERE readings=[10,20]")? == 1
        assert conn.scalar_i64("SELECT id FROM samples WHERE readings=[]")? == 2
        assert conn.scalar_i64("SELECT id FROM samples WHERE readings IS NULL")? == 3
    }
}
```

`write_group(slot, count, lengths, validity)` writes the parent before you fill its children. In the example, validity byte `3` sets the first two bits. A list supplies one length per row, zero for nulls. Its single child holds the concatenated values. Use an empty lengths slice for `.Array(size)` and `.Struct(names)`. An array reserves `size` children per row and a struct reserves one position per field per row. The writer masks descendants of null parents. Supply zero lengths for any list under a masked parent. For an owned Arrow record batch, [the Arrow adapter](../pkg/arrow/README.md) builds this layout automatically.

## Read large results in chunks

Avoid materializing large results with `query`. Use `each_chunk` for scoped reads, or `scan` when you want to advance a `Cursor` explicitly.

Only one active result is allowed per connection at a time. Each `cursor.next()?` replaces the current chunk.

| Method | Behavior |
| --- | --- |
| `Cursor.next(mut c) -> bool` | Advances to the next chunk. Returns `false` when finished. |
| `Cursor.row_count(c) -> u64` | Number of rows in the current chunk. |
| `Cursor.column_count(c) -> u64` | Number of columns. Available before the first `next()?`. |
| `Cursor.column_name(c, col) -> str` | Zero-based column name. Available before the first `next()?` and on empty results. |
| `Cursor.column_type(c, col) -> str` | Full SQL type string. Available before the first `next()?` and on empty results. |
| `Cursor.index_of(c, name) -> u64` | Case-sensitive lookup. Fails with `"Ambiguous column $name"` or `"Unknown column $name"`. |
| `Cursor.sum_i64(c, col) -> i64` | Sums non-null `BIGINT` values in the current chunk (`0` if all null). Fails with `"BIGINT sum overflow"`. |
| `Cursor.copy_i64(c, col, mut dest) -> u64` | Copies a non-null `BIGINT` column in one call. Fails with `"Destination is shorter than the chunk"` or `"Column contains NULL"` before writing. |
| `Cursor.value(c, row, col) -> Value` | Copies one owned cell from the current chunk. |
| `Cursor.collect(mut c) -> Rows` | Materializes all remaining chunks into owned `Rows`. |
| `Cursor.finish(move c) -> u64` | Drains remaining chunks to completion (committing writing CTEs), closes the cursor, and returns the changed-row count. |
| `Cursor.close(move c)` | Interrupts an unfinished streaming query so closing does not block, then releases the connection slot. |

You can optionally run `SET max_streaming_buffer_size = '256KB'` on a connection to tune DuckDB's queue of unread results, then run `RESET max_streaming_buffer_size` after closing the reader. Neither that setting nor `memory_limit` caps total process memory. See the [streaming benchmark](../bench/README.md#peak-memory-during-a-long-scan) for measured comparisons.

```blood
test "native guide: read chunks with each_chunk and Cursor" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let _ = conn.exec("SET max_streaming_buffer_size = '256KB'")?

        let stopped_rows: u64 = 0
        conn.each_chunk("SELECT i AS id FROM range(100000) t(i)") { c: duckdb.Cursor =>
            stopped_rows += c.row_count()
            false
        }?
        assert stopped_rows > 0 && stopped_rows < 100000

        let cursor = conn.scan("SELECT i AS id FROM range(100000) t(i)")?
        defer duckdb.Cursor.close(move cursor)
        let col = cursor.index_of("id")?
        let total: i64 = 0
        let first_copied: u64 = 0
        while cursor.next()? {
            if first_copied == 0 {
                let buf = Vec.filled(cursor.row_count(), 0i64)
                first_copied = cursor.copy_i64(col, mut buf.slice_mut(0, cursor.row_count()))?
                assert buf[0] == 0
            }
            total += cursor.sum_i64(col)?
        }
        assert first_copied > 0
        assert total == 4999950000
    }
}
```

## Read and write Parquet, CSV, and JSON

The native package ([pkg/duckdb/package.blood](../pkg/duckdb/package.blood)) statically links `core_functions_extension`, `icu_extension`, `parquet_extension`, and `json_extension` and registers all four automatically when the first database opens (giving timezone/calendar settings, `TIMESTAMPTZ` casts, Parquet, and JSON out of the box with no downloads). On ordinary dynamic-libc Linux, macOS, and Windows builds, `duckdb_loadable_extensions` and `duckdb_httplib` are also linked so `INSTALL`/`LOAD` of external DuckDB extensions works on demand (`duckdb.loadable_extensions_enabled()` reports availability; fully static Linux glibc builds safely disable `dlopen`-based extensions).

| Format | Registration | Write SQL (bind path as `?`) | Read SQL |
| --- | --- | --- | --- |
| Parquet | Automatic on first open (no extra call needed). | `COPY ... TO (?) (FORMAT PARQUET)` | `read_parquet(?)` |
| JSON | Automatic on first open (no extra call needed). | `COPY ... TO (?) (FORMAT JSON)` | `read_json(?)`, `read_ndjson(?)` |
| CSV | Core function; no extra call needed. | `COPY ... TO (?) (FORMAT CSV, HEADER)` | `read_csv(?)` |

Failure during static registration returns `"Could not register core functions"`, `"Could not register ICU"`, `"Could not register JSON"`, or `"Could not register Parquet"`.

### File access and paths

- By default, `external_access` is `true`—even for an in-memory database. DuckDB can read, write, and attach files anywhere the process has OS permission.
- `read_only: true` prevents writes to the attached database file, but still allows `COPY ... TO`, temporary tables, and attachments when `external_access` is `true`.
- `external_access: false` in `duckdb.Config` sets `enable_external_access = false`, which blocks `COPY`, `read_parquet`, `read_csv`, `read_json`, and `read_ndjson` filesystem access.
- Bind paths as parameters in both directions. The parentheses in `COPY ... TO (?)` let you pass a path containing spaces or apostrophes without escaping it by hand.

```blood
test "native guide: round-trip Parquet, CSV, and JSON files" {
    provide { duckdb.Engine, std.sys.SystemEnv, std.sys.SystemFs } {
        let tmp = std.r#test.TempDir.with_prefix("duckdb-native-formats")?
        defer std.r#test.TempDir.close_quiet(move tmp)
        let parquet_path = std.path.join(std.r#test.TempDir.path(tmp), "today's sales.parquet")
        let csv_path = std.path.join(std.r#test.TempDir.path(tmp), "today's sales.csv")
        let json_path = std.path.join(std.r#test.TempDir.path(tmp), "today's sales.json")

        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let _ = conn.exec("CREATE TABLE sales(id BIGINT, cents BIGINT)")?
        let _ = conn.exec("INSERT INTO sales VALUES (1, 250), (2, 500)")?

        let _ = conn.exec_params("COPY sales TO (?) (FORMAT PARQUET)", [.Text(parquet_path.clone())])?
        let _ = conn.exec_params("COPY sales TO (?) (FORMAT CSV, HEADER)", [.Text(csv_path.clone())])?
        let _ = conn.exec_params("COPY sales TO (?) (FORMAT JSON)", [.Text(json_path.clone())])?

        assert conn.scalar_i64_params("SELECT sum(cents)::BIGINT FROM read_parquet(?)", [.Text(parquet_path.clone())])? == 750
        assert conn.scalar_i64_params("SELECT sum(cents)::BIGINT FROM read_csv(?)", [.Text(csv_path.clone())])? == 750
        assert conn.scalar_i64_params("SELECT sum(cents)::BIGINT FROM read_json(?)", [.Text(json_path.clone())])? == 750
        assert conn.scalar_i64("SELECT json_array_length('[1,2,3]')::BIGINT")? == 3
    }
}
```

### Convert newline-delimited JSON to Parquet

Declare the input types with `columns` so an unusual first record cannot change the inferred schema. Bind the input path first and the output path second.

```blood
test "native guide: read typed NDJSON and write Parquet" {
    provide { duckdb.Engine, std.sys.SystemEnv, std.sys.SystemFs } {
        let tmp = std.r#test.TempDir.with_prefix("duckdb-native-ndjson")?
        defer std.r#test.TempDir.close_quiet(move tmp)
        let folder = std.r#test.TempDir.path(tmp)
        let source = std.path.join(folder, "today's orders.ndjson")
        let target = std.path.join(folder, "today's orders.parquet")
        std.sys.write_text(source, "{\"id\":1,\"cents\":250}\n{\"id\":2,\"cents\":500}\n")?

        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let _ = conn.exec_params(
            "COPY (SELECT * FROM read_ndjson(?, columns={'id': 'BIGINT', 'cents': 'BIGINT'})) TO (?) (FORMAT PARQUET)",
            [.Text(source.clone()), .Text(target.clone())]
        )?
        assert conn.scalar_i64_params("SELECT sum(cents)::BIGINT FROM read_parquet(?)", [.Text(target.clone())])? == 750
    }
}
```

### Require integer cents in NDJSON

A declared `BIGINT` column can round `399.7` to `400` and convert `"399"` to `399`. When the feed must contain JSON integers, check the raw type before casting. DuckDB can report positive integers as `UBIGINT`. Casting to `BIGINT` then checks the signed range.

This import stages validated rows in a temporary table. A bad row fails the whole insert. Export the staged rows only after the import succeeds, so the file is read just once.

```blood
test "native guide: validate strict integer cents before writing Parquet" {
    provide { duckdb.Engine, std.sys.SystemEnv, std.sys.SystemFs } {
        let tmp = std.r#test.TempDir.with_prefix("duckdb-native-strict-cents")?
        defer std.r#test.TempDir.close_quiet(move tmp)
        let folder = std.r#test.TempDir.path(tmp)
        let source = std.path.join(folder, "orders.ndjson")
        let target = std.path.join(folder, "orders.parquet")
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let _ = conn.exec("CREATE TEMP TABLE checked_orders(cents BIGINT NOT NULL)")?
        let ingest = """
            INSERT INTO checked_orders
            SELECT CASE WHEN json_type(json, '$.cents') IN ('BIGINT', 'UBIGINT')
                        THEN json_extract_string(json, '$.cents')::BIGINT
                        ELSE error('expected integer cents') END
            FROM read_ndjson_objects(?)
            """
        let invalid: Vec<str> = [
            "{\"cents\":399.7}", "{\"cents\":\"399\"}", "{}", "{\"cents\":null}",
            "{\"cents\":9223372036854775808}", "{\"cents\":"
        ]
        for row in invalid {
            std.sys.write_text(source, "{\"cents\":250}\n$row\n")?
            assert (try conn.exec_params(ingest, [.Text(source.clone())])) is .Err(_)
        }
        assert conn.scalar_i64("SELECT count(*) FROM checked_orders")? == 0

        std.sys.write_text(source, "{\"cents\":250}\n{\"cents\":-399}\n")?
        let _ = conn.exec_params(ingest, [.Text(source.clone())])?
        let _ = conn.exec_params("COPY checked_orders TO (?) (FORMAT PARQUET)", [.Text(target.clone())])?
        assert conn.scalar_i64_params("SELECT sum(cents)::BIGINT FROM read_parquet(?)", [.Text(target.clone())])? == -149
    }
}
```

### Reject malformed CSV with a known layout

DuckDB can infer a dialect that treats double quotes as ordinary text, even with `strict_mode=true`. Specify the dialect and column types for a known feed.

Explicit `columns` assign values by position. A swapped or duplicate header can silently put data in the wrong column. For a file that stays unchanged during import, read the first record as text with `header=false` and check its names in order before reading the typed rows.

```blood
priv fn csv_header_is_id_note(conn: duckdb.Connection, path: str) -> bool needs { duckdb.Engine } fails { duckdb.Error } {
    let probe = """
        SELECT first, second FROM read_csv(?, auto_detect=false, header=false,
            delim=',', quote='"', escape='"', strict_mode=true,
            columns={'first': 'VARCHAR', 'second': 'VARCHAR'}) LIMIT 1
        """
    let rows = conn.query(probe, [.Text(path.clone())])?
    if rows.rows.len() != 1 { return false }
    if rows.rows[0][0] is .Text(first) && rows.rows[0][1] is .Text(second) {
        return first == "id" && second == "note"
    }
    false
}

test "native guide: explicit CSV header and dialect checks reject wrong names and truncation" {
    provide { duckdb.Engine, std.sys.SystemEnv, std.sys.SystemFs } {
        let tmp = std.r#test.TempDir.with_prefix("duckdb-native-csv")?
        defer std.r#test.TempDir.close_quiet(move tmp)
        let folder = std.r#test.TempDir.path(tmp)
        let valid_path = std.path.join(folder, "valid.csv")
        let header_only_path = std.path.join(folder, "header-only.csv")
        let wrong_path = std.path.join(folder, "wrong.csv")
        let duplicate_path = std.path.join(folder, "duplicate.csv")
        let broken_path = std.path.join(folder, "broken.csv")
        std.sys.write_text(valid_path, "id,note\n1,\"hello, world\"\n2,\"it's \"\"fine\"\"\"\n")?
        std.sys.write_text(header_only_path, "id,note\n")?
        std.sys.write_text(wrong_path, "note,id\n1,\"hello, world\"\n")?
        std.sys.write_text(duplicate_path, "id,id\n1,\"hello, world\"\n")?
        std.sys.write_text(broken_path, "id,note\n1,\"truncated\n")?

        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let read = """
            SELECT note FROM read_csv(?, auto_detect=false, header=true,
                delim=',', quote='"', escape='"', strict_mode=true,
                columns={'id': 'BIGINT', 'note': 'VARCHAR'}) ORDER BY id
            """

        assert csv_header_is_id_note(conn, valid_path)?
        assert csv_header_is_id_note(conn, header_only_path)?
        assert !csv_header_is_id_note(conn, wrong_path)?
        assert !csv_header_is_id_note(conn, duplicate_path)?

        let rows = conn.query(read, [.Text(valid_path.clone())])?
        assert rows.rows.len() == 2
        if rows.rows[0][0] is .Text(a) { assert a == "hello, world" } else { assert false }
        if rows.rows[1][0] is .Text(b) { assert b == "it's \"fine\"" } else { assert false }
        let header_only = conn.query(read, [.Text(header_only_path.clone())])?
        assert header_only.rows.len() == 0
        assert (try conn.query(read, [.Text(broken_path.clone())])) is .Err(_)
    }
}
```

## Monitor progress and cancel a query

Call `conn.control()?` for a `duckdb.Control`. It is a small copyable reference to the session. Pass it to any task and drop it when you are done. It needs no close and never keeps a database file open.

- `control.interrupt()?` asks the current query to stop and returns `true`. The query then fails with an ordinary `duckdb.Error`, and the connection stays usable. An interrupt sent before the query starts, or while `exec`, `exec_script` or `tx` runs `BEGIN`, `COMMIT` or `ROLLBACK`, has no effect.
- `control.progress()?` returns `.Some(duckdb.Progress { percentage: f64, processed: u64, total: u64 })`. A `percentage` of `-1` means progress is unavailable. Enable `enable_progress_bar` for tracking.
- The control goes stale once the connection, and every statement, cursor, batch and stream made from it, has closed. From then on `interrupt` returns `false` and `progress` returns `.None`. It can never reach another session.
- A control follows the connection, not one query, so a late interrupt can hit the next query. Coordinate before reusing the connection.

```blood
test "native guide: inspect progress and interrupt an active cursor" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)

        let control = {
            let conn = db.connect()?
            defer duckdb.Connection.close(move conn)
            let control = conn.control()?
            {
                let cursor = conn.scan("SELECT * FROM range(1000000000)")?
                defer duckdb.Cursor.close(move cursor)
                assert cursor.next()?
                assert control.progress()? is .Some(p) && p.percentage >= -1.0
                assert control.interrupt()?
                assert (try cursor.next()) is .Err(_)
            }
            assert conn.scalar_i64("SELECT 42::BIGINT")? == 42
            control
        }

        // The connection is closed, so the control is stale.
        assert !control.interrupt()?
        assert control.progress()? is .None
    }
}
```

## Run queries in parallel

Open the database once, let each task borrow `db`, and have each task open its own connection. This works with `fork`, `all` and `par_map`.

```blood
priv fn region_total(db: duckdb.Database, area: i64) -> i64 needs { duckdb.Engine } fails { duckdb.Error } {
    let conn = db.connect()?
    defer duckdb.Connection.close(move conn)
    conn.scalar_i64_params("SELECT sum(cents)::BIGINT FROM sales WHERE region = ?", [.Int(area)])?
}

test "native guide: borrow one database in several tasks" {
    provide { duckdb.Engine, std.tasks.PoolTasks } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE sales AS SELECT i % 4 AS region, 5::BIGINT AS cents FROM range(1000) t(i)")?

        // A fixed set of queries.
        let (north, south) = all { region_total(db, 0)?, region_total(db, 1)? }
        assert north == 1250 && south == 1250

        // One task beside other work.
        let east = scope {
            let task = fork { region_total(db, 2)? }
            std.tasks.Task.join(move task)
        }
        assert east? == 1250

        // One query per input. The closure cannot fail, so return a Result.
        let regions: Vec<i64> = [0, 1, 2, 3]
        let totals = std.tasks.par_map(regions.view_of(), |area: i64| try region_total(db, area))
        let sum: i64 = 0
        for total in move totals { sum += total? }
        assert sum == 5000
    }
}
```

| Situation | Use |
| --- | --- |
| A few queries, or one per input | Borrow `db` and connect in each task, as above |
| Many small jobs that repeat the same statement | [Long-lived workers](#keep-workers-running), each with one connection and its prepared statements |
| A server or library where any task may need a connection, with a limit and a timeout | A [`Pool`](#share-a-pool) |

Blood and the driver set these limits:

- The compiler refuses to share a `Connection`, `Statement`, `Cursor`, `ColumnBatch` or `ArrowStream` between tasks.
- DuckDB v2 uses one process-wide `environment`: opening a file read-write while another read-only or read-write `Database` (or retained `Connection`) on the same canonical path is still open in the same process fails. Open each file once and share one `Database` or `Pool`, or close all handles before reopening in another mode.
- When moving a `duckdb.Database` into a Blood 0.0.25 `shareable service` `layer`, bind it with `let db: duckdb.Database = keep(move database)` and release it through a named helper (`defer close_db(move db)`) rather than `view duckdb.Database` or method syntax `defer database.close()` inside a `layer` step.
- `par_map` closures cannot fail. Return `try job(db, x)` and unwrap each result afterwards.
- A connection can move to another task through a `std.sync.Channel`. Close everything made from it first. Until then, statements on another thread fail with `"Close the statements, cursors, batches and streams of this connection before using it on another thread."`
- [duckdb.sql](adapters.md#sql-adapter-duckdbsql) runs queries one at a time on a single connection. Parallel tasks need the native driver.

### Keep workers running

Give each worker one connection and feed it jobs through a `Channel`. The connection and its prepared statements last for the whole run.

```blood
priv fn square_worker(db: duckdb.Database, jobs: std.sync.Channel<i64>, results: std.sync.Channel<i64>) -> u64 needs { duckdb.Engine } fails { duckdb.Error } {
    let conn = db.connect()?
    defer duckdb.Connection.close(move conn)
    let stmt = conn.prepare("SELECT (?::BIGINT * 2)::BIGINT")?
    defer duckdb.Statement.close(move stmt)
    let served: u64 = 0
    loop {
        // A closed channel delivers its remaining jobs, then ends the loop.
        let job = jobs.recv() catch { std.sync.ChannelClosed { .. } => return served }
        assert results.send(stmt.scalar_i64([.Int(job)])?).is_ok()
        served += 1
    }
}

test "native guide: feed long-lived workers from a channel" {
    provide { duckdb.Engine, std.tasks.PoolTasks } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let jobs = std.sync.Channel.new<i64>(0)
        defer std.sync.Channel.release(move jobs)
        let results = std.sync.Channel.new<i64>(0)
        defer std.sync.Channel.release(move results)

        for i in 0..100 { assert jobs.send(i.to_i64()).is_ok() }
        jobs.close()
        let (a, b) = all { square_worker(db, jobs, results)?, square_worker(db, jobs, results)? }
        assert a + b == 100

        let total: i64 = 0
        for _ in 0..100 { total += results.recv()? }
        assert total == 9900
    }
}
```

### Share a pool

A `duckdb.Pool` owns a database and limits how many connections run at once. `pool.with` opens a connection, lends it to your code and closes it afterwards. Tasks can borrow the pool. Put the checkout in a named function, because Blood refuses its closure directly inside `all` and `par_map`.

```blood
priv fn sales_in(pool: duckdb.Pool, area: i64) -> i64 needs { duckdb.Engine } fails { duckdb.Error } {
    pool.with { mut conn: duckdb.Connection =>
        conn.scalar_i64_params("SELECT count(*)::BIGINT FROM sales WHERE region = ?", [.Int(area)])?
    }?
}

test "native guide: share a pool between tasks" {
    provide { duckdb.Engine, std.tasks.PoolTasks } {
        let db = duckdb.open_with(":memory:", duckdb.Config { threads: 2 })?
        let pool = duckdb.Pool.new(move db, duckdb.PoolConfig { max_connections: 4, acquire_timeout_ms: 2000 })?
        defer duckdb.Pool.close(move pool)
        pool.with { mut conn: duckdb.Connection =>
            let _ = conn.exec("CREATE TABLE sales AS SELECT i % 4 AS region FROM range(1000) t(i)")?
        }?

        let regions: Vec<i64> = [0, 1, 2, 3]
        let counts = std.tasks.par_map(regions.view_of(), |area: i64| try sales_in(pool, area))
        for count in move counts { assert count? == 250 }

        duckdb.Pool.shutdown(pool)
        assert (try sales_in(pool, 0)) is .Err(e) && e.code == duckdb.CLOSED
    }
}
```

- **Open:** `Pool.open(path, config)?` uses default engine settings. `Pool.open_with(path, db_config, config)?` and `Pool.open_read_only(path, config)?` pass engine configuration directly, or open the database yourself and pass it to `Pool.new(move db, config)?`. The pool then owns `db` and closes it, even if `Pool.new` fails.
- **Wait:** `max_connections` defaults to 8 and `acquire_timeout_ms` to 5000. A checkout that waits longer fails with `duckdb.POOL_TIMEOUT`. `0` fails at once. A nested checkout needs a second connection, so pass `conn` down instead.
- **State:** every checkout is a new session. Temporary tables, `USE` and prepared statements never reach the next one. Run any per-session `SET` inside the checkout. Plain `SET` still reaches everyone for settings that DuckDB keeps globally, such as `default_order`, `threads` and `memory_limit`.
- **Transactions:** use `conn.tx`. If the body returns with a manual transaction still open, the pool rolls it back and the checkout fails.
- **Results:** close every cursor and stream inside the body. If a `SELECT` is left that was not read to its end, the pool stops it and the checkout fails.
- **Stop:** `Pool.shutdown(pool)` refuses new checkouts, fails the waiting ones with `duckdb.CLOSED` and lets running ones finish without waiting. `Pool.shutdown_and_wait(pool)?` also blocks until the database handle and all active checkouts finish (failing with `duckdb.CANCELLED` if the calling scope is cancelled first).
- **Share:** `pool.share()` returns another handle for a task that outlives the scope. Close each handle once.
- **Cancel:** take `conn.control()?` inside the checkout and hand it to a watcher. It cannot interrupt the next user, because every checkout is a new session.

**A pool does not isolate untrusted SQL.** Global settings, `ATTACH`, secrets and extensions belong to the database, so every checkout sees them. Use separate processes for that.

**Traps behind `@export`:** when a host survives a trap inside a checkout, Blood skips `defer`. That checkout's slot and connection are lost until the process exits, and a database file can stay locked.

### Retry conflicts

Tasks can write at the same time. If two transactions change the same row, one fails. `e.is_conflict()` identifies that case, and `conn.tx` has already rolled back, so run the whole transaction again. Limit the attempts, and keep effects outside the database out of the retried body.

```blood
priv fn add_visit(pool: duckdb.Pool) needs { duckdb.Engine } fails { duckdb.Error } {
    pool.with { mut conn: duckdb.Connection =>
        conn.tx { tx: duckdb.Connection =>
            let _ = tx.exec("UPDATE visits SET n = n + 1")?
        }?
    }?
}

priv fn add_visit_retrying(pool: duckdb.Pool) needs { duckdb.Engine } fails { duckdb.Error } {
    for _ in 0..1000 {
        match try add_visit(pool) {
            .Ok(_) => return
            .Err(e) => if !e.is_conflict() { fail e }
        }
    }
    add_visit(pool)?
}

test "native guide: retry conflicting transactions" {
    provide { duckdb.Engine, std.tasks.PoolTasks } {
        let pool = duckdb.Pool.open(":memory:", duckdb.PoolConfig {})?
        defer duckdb.Pool.close(move pool)
        pool.with { mut conn: duckdb.Connection =>
            conn.exec_script("CREATE TABLE visits(n BIGINT); INSERT INTO visits VALUES (0)")?
        }?
        let tasks: Vec<i64> = [1, 2, 3, 4]
        let done = std.tasks.par_map(tasks.view_of(), |_: i64| try add_visit_retrying(pool))
        for result in move done { result? }
        let n = pool.with { mut conn: duckdb.Connection => conn.scalar_i64("SELECT n FROM visits")? }?
        assert n == 4
    }
}
```

### Choose `threads`

DuckDB also splits a single query across engine threads. All connections to one database share those threads, so do not multiply `threads` by the number of tasks.

- For a few large queries keep the default, `0`, which lets DuckDB decide.
- For many queries at once try a lower number. With `threads: 1` each query runs on the task that called it, and your tasks provide the parallelism.
- Set it with `duckdb.open_with(path, duckdb.Config { threads: 1 })?` and measure your own workload.

## Handle duckdb.Error and error codes

Driver calls report failures as `duckdb.Error { code: i32, message: str }`, where `message` is an owned Blood string. Use `e.kind()` (`duckdb.ErrorKind`) for structured classification instead of matching diagnostic text.

| Code | Meaning |
| --- | --- |
| Positive (`> 0`) | DuckDB error code passed through from [duckdb_v2.h](../pkg/duckdb/src/duckdb/duckdb_v2.h) (for example `2005` when `describe` encounters a dynamic `PIVOT`, or `6002` on a write conflict or a rollback with no active transaction; `e.is_conflict()` tells them apart). |
| `-2` | Local driver error: invalid argument, parameter arity mismatch, unsupported column type, nesting limit, transaction guard violation, rollback poison, or failed extension registration. A native DuckDB version mismatch (internal code `-5`) is also mapped to `-2` with message `"Expected DuckDB v2.0.1. Check the linked library."`. |
| `duckdb.CLOSED` (`-6`) | The pool is shut down. |
| `duckdb.POOL_TIMEOUT` (`-7`) | No connection became free within `acquire_timeout_ms`. |
| `duckdb.CANCELLED` (`-8`) | The task was cancelled while waiting for a connection. |
| Any other nonzero code with no error text | Fallback formatted as `"DuckDB call failed ($code)"` (applies to positive or negative codes when DuckDB did not return error text; `$code` is replaced with the numeric code). |

Use `?` to propagate errors, `try` to inspect `.Ok` / `.Err`, or `catch` to match `duckdb.Error { code, message }`. After normal SQL, bind, or arity failures, the connection remains usable. Only a failed cleanup rollback inside `conn.tx` poisons the connection and requires closing and reopening it.

```blood
test "native guide: handle duckdb.Error codes and reuse the connection" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let missing = try conn.exec("SELECT * FROM missing_native_table")
        if missing is .Err(e) {
            assert e.code > 0
            assert e.message.contains("missing_native_table")
        } else {
            assert false
        }

        let bad_arity = try conn.scalar_i64_params("SELECT ?::BIGINT", [])
        if bad_arity is .Err(e) {
            assert e.code == -2
            assert e.message.contains("Expected 1")
        } else {
            assert false
        }

        assert conn.scalar_i64("SELECT 42::BIGINT")? == 42
    }
}
```

## Next

- [Native API reference](native-api.md)
- [Adapters: Blood SQL and Arrow](adapters.md)
- [Errors and troubleshooting](errors.md)
- [Platform support](platforms.md)
- [Deployment](deployment.md)
- [Browser guide](browser.md)
- [Quickstart](../examples/quickstart/README.md)
