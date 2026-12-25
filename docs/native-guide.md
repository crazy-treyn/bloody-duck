# Native guide

A step-by-step tutorial for Blood developers using the native `duckdb` package. It covers file databases, configuration, SQL execution shapes, prepared statements, transactions, chunked scans, Parquet/CSV/JSON files, progress and cancellation, and error handling.

This project is experimental, pre-1.0, and unreleased. It is pinned to Blood 0.0.22 and DuckDB 2.0.1.

**What you need:** Blood 0.0.22 and the native `duckdb` package installed with `allow_ffi: true`. For platform prerequisites and installation commands, see the [quickstart](../examples/quickstart/README.md). Driver functions require the `duckdb.Engine` capability and report failures with `duckdb.Error`. Provide `duckdb.Engine` at your application or test boundary.

## Open and reopen a file database

Use `duckdb.open_memory()?` for a fresh in-memory database, or `duckdb.open(path)?` to open or create a database file. Call `db.connect()?` to create a connection.

`Database`, `Connection`, `Statement`, `Cursor`, `ColumnBatch`, `Control`, and `ArrowStream` are linear handles. Close each one exactly once with `defer ...close(move handle)` immediately after opening it so cleanup runs on early returns and errors.

A few lifetime rules apply across your application:

- Open each database file once and create one connection per worker with `db.connect()?`. Multiple connections share committed state and keep separate settings and temporary tables.
- While any handle to a database file is open, the shared engine environment rejects a second open of the same canonical path. Avoid hard links, bind mounts, and other aliases to the same file.
- A `Connection` keeps its `Database` alive after `Database.close`. Statements, cursors, Arrow streams, column batches, and controls also retain the session they need until closed.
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
| `threads` | `u64` | `0` | Leave thread count to DuckDB when `0`; otherwise set `threads`. |
| `memory_limit` | `str` | `""` | Use DuckDB's default buffer manager limit when empty; otherwise set `memory_limit` (for example `"256MB"`). NUL fails with `"NUL in memory limit"`. |
| `read_only` | `bool` | `false` | Protect the initially attached, existing database file against writes. |
| `external_access` | `bool` | `true` | Set `enable_external_access`, controlling external file reads, writes, and attachments. |
| `autoinstall_extensions` | `bool` | `false` | Set `autoinstall_known_extensions`. Automatic installation is off by default. |

Keep these limits in mind:

- `read_only: true` protects the attached database file, but still allows temporary tables, file exports, and other attachments when `external_access` is `true`.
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

Pick the execution method that matches the result you expect.

| Method | Returns | Behavior |
| --- | --- | --- |
| `conn.exec(sql)` | `u64` | Executes one statement to completion, drains results, and returns the changed-row count. |
| `conn.exec_params(sql, params)` | `u64` | Executes one parameterized statement and returns the changed-row count. |
| `conn.exec_script(sql)` | unit | Executes multiple statements sequentially with no implicit transaction. |
| `conn.scalar_i64(sql)` / `conn.scalar_i64_params(sql, params)` | `i64` | Requires one row and one non-null `BIGINT` column. Performs no implicit casts. |
| `conn.scalar(sql, params)` | `duckdb.Value` | Requires one row and one column of any supported type, including SQL `NULL` as `.Null`. |
| `conn.query(sql, params)` | `duckdb.Rows` | Materializes all owned rows into `Rows { names: Vec<str>, rows: Vec<Vec<Value>> }`. |
| `conn.each_chunk(sql) { c => ... }` | unit | Borrows one `Cursor` chunk at a time and closes it automatically on exit or error. |
| `conn.scan(sql)` | `duckdb.Cursor` | Returns an owned linear `Cursor` for explicit chunk-by-chunk reading. |
| `conn.describe(sql)` | `duckdb.Description` | Binds one statement without executing and returns `columns` and `parameters` (`Field { name, sql_type }`). |
| `conn.prepare(sql)` | `duckdb.Statement` | Compiles a reusable statement for positional or named parameters. |

Important rules:

- Only `exec_script` accepts multiple SQL statements. Single-statement calls enforce `"Expected one SQL statement"` and `"Multiple SQL statements are not allowed"` before executing anything.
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

Because DuckDB can accept `COMMIT` on an aborted transaction and silently roll it back, `tx` probes the session with `SELECT 1` before issuing `COMMIT`. If rollback itself fails during cleanup, `tx` preserves the primary error and poisons the connection: later operations fail with `"Rollback failed. Close this connection and open another."`.

| Operation inside `conn.tx` | Allowed? | Notes |
| --- | --- | --- |
| `tx.exec`, `tx.exec_params`, `tx.scalar`, `tx.scalar_i64`, `tx.query` | Yes | Single statements on the guarded connection. |
| `tx.prepare`, `stmt.exec`, `stmt.exec_many`, `stmt.query`, `stmt.scalar` | Yes | Results close before returning. |
| `tx.each_chunk`, `stmt.each_chunk` | Yes | Scoped reads close their cursor on every exit. |
| Nested `conn.tx` | No | Fails with `"DuckDB does not support nested transactions"`. |
| `scan`, `Statement.scan`, `arrow_stream`, `Statement.arrow_stream`, `duckdb.arrow.query`, `duckdb.arrow.query_prepared` | No | Reserves the session; fails with `"Cannot start a transaction or return a live stream inside tx. Use each_chunk for scoped reads."`. |
| Transaction control, `EXPLAIN`, `PRAGMA` wrappers (including `IMPORT DATABASE`) | No | Fails with `"Cannot issue transaction control inside tx"`. |

Additional rules:

- An already-open `Cursor` or `ArrowStream` blocks starting `conn.tx` until it is closed.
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

        let failed = try {
            conn.tx { tx: duckdb.Connection =>
                let _ = tx.exec("INSERT INTO balance VALUES (999)")?
                tx.exec("INSERT INTO missing_table VALUES (1)")?
            }?
        }
        assert failed is .Err(_)
        assert conn.scalar_i64("SELECT count(*) FROM balance")? == 2
    }
}
```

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
| `Cursor.close(move c)` | Closes the cursor and releases the connection slot. |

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

The native package ([pkg/duckdb/package.blood](../pkg/duckdb/package.blood)) statically links `core_functions_extension`, `parquet_extension`, and `json_extension`. No runtime downloads are required.

| Format | Registration | Write SQL | Read SQL |
| --- | --- | --- | --- |
| Parquet | Call `duckdb.enable_parquet()?` before opening the first database. | `COPY ... TO 'path.parquet' (FORMAT PARQUET)` | `read_parquet(?)` |
| JSON | Call `duckdb.enable_json()?` before opening the first database. | `COPY ... TO 'path.json' (FORMAT JSON)` | `read_json(?)` |
| CSV | Core function; no extra call needed. | `COPY ... TO 'path.csv' (FORMAT CSV, HEADER)` | `read_csv(?)` |

Registration for `enable_json()` and `enable_parquet()` is process-wide and applies to subsequently opened instances. Failure returns `"Could not register JSON"` or `"Could not register Parquet"`.

Where files may be written and read:

- By default, `external_access` is `true`—even for an in-memory database. DuckDB can read, write, and attach files anywhere the process has OS permission.
- `read_only: true` prevents writes to the attached database file, but still allows `COPY ... TO`, temporary tables, and attachments when `external_access` is `true`.
- `external_access: false` in `duckdb.Config` sets `enable_external_access = false`, which blocks `COPY`, `read_parquet`, `read_csv`, and `read_json` filesystem access.
- Bind file paths as parameters (`read_parquet(?)`) when reading. When writing with `COPY ... TO '...'`, escape single quotes in the path (`path.replace("'", "''")`).

```blood
test "native guide: round-trip Parquet, CSV, and JSON files" {
    provide { duckdb.Engine, std.sys.SystemEnv, std.sys.SystemFs } {
        duckdb.enable_json()?
        duckdb.enable_parquet()?

        let tmp = std.r#test.TempDir.with_prefix("duckdb-native-formats")?
        defer std.r#test.TempDir.close_quiet(move tmp)
        let parquet_path = std.path.join(std.r#test.TempDir.path(tmp), "sales.parquet")
        let csv_path = std.path.join(std.r#test.TempDir.path(tmp), "sales.csv")
        let json_path = std.path.join(std.r#test.TempDir.path(tmp), "sales.json")

        let parquet_sql = parquet_path.replace("'", "''")
        let csv_sql = csv_path.replace("'", "''")
        let json_sql = json_path.replace("'", "''")

        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let _ = conn.exec("CREATE TABLE sales(id BIGINT, cents BIGINT)")?
        let _ = conn.exec("INSERT INTO sales VALUES (1, 250), (2, 500)")?

        let _ = conn.exec("COPY sales TO '$parquet_sql' (FORMAT PARQUET)")?
        let _ = conn.exec("COPY sales TO '$csv_sql' (FORMAT CSV, HEADER)")?
        let _ = conn.exec("COPY sales TO '$json_sql' (FORMAT JSON)")?

        assert conn.scalar_i64_params("SELECT sum(cents)::BIGINT FROM read_parquet(?)", [.Text(parquet_path.clone())])? == 750
        assert conn.scalar_i64_params("SELECT sum(cents)::BIGINT FROM read_csv(?)", [.Text(csv_path.clone())])? == 750
        assert conn.scalar_i64_params("SELECT sum(cents)::BIGINT FROM read_json(?)", [.Text(json_path.clone())])? == 750
        assert conn.scalar_i64("SELECT json_array_length('[1,2,3]')::BIGINT")? == 3
    }
}
```

## Monitor progress and cancel a query

Call `conn.control()` to create a linear `duckdb.Control` handle. Close it with `defer duckdb.Control.close(move control)`. It targets the connection's current query, including any subsequent query.

- `control.progress()?` returns `duckdb.Progress { percentage: f64, processed: u64, total: u64 }`. Only its `percentage` field is `-1` when progress is unavailable. Enable `enable_progress_bar` for progress tracking.
- `control.interrupt()?` cancels the active operation on the connection, returns unit, and fails only on error.
- Keep the `Control` handle separate when monitoring or cancelling from another worker, and coordinate cancellation before reusing the connection.
- A `Control` handle retains the database session, so a database file stays locked until you close the `Control` handle too.

```blood
test "native guide: inspect progress and interrupt an active cursor" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)

        let control = conn.control()
        defer duckdb.Control.close(move control)

        {
            let cursor = conn.scan("SELECT * FROM range(1000000000)")?
            defer duckdb.Cursor.close(move cursor)
            assert cursor.next()?
            let p = control.progress()?
            assert p.percentage >= -1.0
            control.interrupt()?
            assert (try cursor.next()) is .Err(_)
        }

        assert conn.scalar_i64("SELECT 42::BIGINT")? == 42
    }
}
```

## Handle duckdb.Error and error codes

Driver calls report failures as `duckdb.Error { code: i32, message: str }`, where `message` is an owned Blood string.

| Code | Meaning |
| --- | --- |
| Positive (`> 0`) | DuckDB error code passed through from [duckdb_v2.h](../pkg/duckdb/src/duckdb/duckdb_v2.h) (for example `2005` when `describe` encounters a dynamic `PIVOT`, or `6002` on a commit conflict or rollback with no active transaction). |
| `-2` | Local driver error: invalid argument, parameter arity mismatch, unsupported column type, nesting limit, transaction guard violation, rollback poison, or failed extension registration. A native DuckDB version mismatch (internal code `-5`) is also mapped to `-2` with message `"Expected DuckDB v2.0.1. Check the linked library."`. |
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
