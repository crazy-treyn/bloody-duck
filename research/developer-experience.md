# Native DuckDB guide

Start with the [sales application](../examples/sales/main.blood). Add the [native package](../README.md#install-in-your-application) with `allow_ffi: true` and provide `duckdb.Engine` at the application boundary. Driver functions generally declare `needs { duckdb.Engine } fails { duckdb.Error }`. Use `?` to propagate failures and `defer` to release linear resources, including on early return.

## Open and configure

`duckdb.open_memory()?` creates a fresh in-memory database. `duckdb.open("shop.duckdb")?` opens or creates a file. For a configured session, open the database first and create connections from it.

```blood
test "configure one database and share it across sessions" {
    provide { duckdb.Engine } {
        let db = duckdb.open_with(":memory:", duckdb.Config {
            threads: 2, memory_limit: "256MB", external_access: false
        })?
        defer duckdb.Database.close(move db)
        let writer = db.connect()?
        defer duckdb.Connection.close(move writer)
        let reader = db.connect()?
        defer duckdb.Connection.close(move reader)

        let _ = writer.exec("CREATE TABLE sales(cents BIGINT)")?
        let _ = writer.exec_params("INSERT INTO sales VALUES (?)", [.Int(250)])?
        assert reader.scalar_i64("SELECT cents FROM sales")? == 250
    }
}
```

| Config field | Default | Effect |
| --- | --- | --- |
| `threads` | `0` | Leave thread count to DuckDB, or request a specific count |
| `memory_limit` | `""` | DuckDB's default buffer manager limit, or a size such as `"512MB"` |
| `read_only` | `false` | Protect the initially attached, existing database file against writes |
| `external_access` | `true` | Allow DuckDB to open external files, including CSV and Parquet |
| `autoinstall_extensions` | `false` | Opt in to DuckDB automatically installing known extensions |

Read-only mode still permits temporary tables, file exports and other attachments when external access is enabled. DuckDB rejects a read-only in-memory database. Disabling external access restricts engine file operations. It does not make arbitrary SQL safe. Bind data, keep SQL text trusted and use process isolation for untrusted workloads. The memory limit does not cap the process or owned Blood allocations.

Call `duckdb.enable_json()?` or `duckdb.enable_parquet()?` before opening the first database that needs the extension. Registration is process-wide and applies to subsequently opened instances. See the [build notes](../README.md) for static and shared linking.

### Lifetimes and concurrency

- Open each database file once. Tasks can borrow `db`, and each calls `db.connect()?` for itself ([parallel queries](../docs/native-guide.md#run-queries-in-parallel)). Connections share committed database state and keep their own settings and temporary tables. The shared engine environment checks duplicate opens through canonical paths. Avoid hard links, bind mounts and other aliases to the same file.
- Use one active query per connection. Drain or close a cursor or Arrow reader before issuing another query. Serialize operations using that session, including executions through separate prepared handles. A control in another task can monitor or interrupt an active query.
- Close each linear handle exactly once. Connections keep their instance alive after `Database.close`. Statements, cursors, Arrow readers and column batches retain the session they need. A file can remain open until the last handle is closed.
- A failed operation returns an owned `duckdb.Error` with `code` and `message`. Positive codes come from the [pinned v2 API](../pkg/duckdb/src/duckdb/duckdb_v2.h). Negative codes identify local failures, including invalid arguments and unsupported conversions (`-2`), a closed pool (`-6`), a pool timeout (`-7`) and a cancelled wait (`-8`).

## Choose the result shape

| Operation | Contract |
| --- | --- |
| `conn.exec(sql)`, `conn.exec_params(sql, params)` | Drain one statement and return its changed-row count |
| `conn.exec_script(sql)` | Execute a trusted script sequentially, with no implicit transaction |
| `conn.scalar_i64(sql)`, `conn.scalar_i64_params(sql, params)` | Require one non-null BIGINT in exactly one row and column |
| `conn.scalar(sql, params)` | Require one cell of any supported type, including SQL NULL |
| `conn.query(sql, params)` | Materialize owned `Rows` containing `names` and `rows` |
| `conn.each_chunk(sql) { ... }` | Borrow one native chunk at a time and close automatically |
| `conn.scan(sql)` | Own a cursor and control advancement explicitly |
| `conn.describe(sql)` | Bind a single statement and return owned `columns` and `parameters` |
| `conn.prepare(sql)` | Reuse a statement with positional or named arguments |

Only `exec_script` executes multiple SQL statements. The scalar shortcuts reject implicit numeric casts. DuckDB returns `HUGEINT` for `sum(BIGINT)`. Use `scalar` for exact wide values and cast to `BIGINT` only when suitable.

`describe` returns fields with `name` and `sql_type` in DuckDB's binding order. Binding may consult catalogs and external files. Unresolved projections may have placeholder names or type `UNKNOWN`. For a dynamic `PIVOT`, the engine can return error 2005 because the schema depends on execution. Native and Arrow readers will fetch and retain the first batch when needed to resolve such a schema.

## Reuse a statement

```blood
test "bind once per distinct key" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let stmt = conn.prepare(r"SELECT $amount::BIGINT + $amount::BIGINT")?
        defer duckdb.Statement.close(move stmt)
        assert stmt.parameter_count() == 1
        assert stmt.scalar_i64_named([duckdb.NamedValue { name: "amount", value: .Int(21) }])? == 42
    }
}
```

- Use `?` or contiguous `$1`, `$2` parameters with `stmt.exec(params)`, `scalar_i64`, `scalar`, `query`, `scan` and `each_chunk`. Check `stmt.reuses_plan()?` if plan caching matters. Some plans rebind on every execution.
- For named parameters use `exec_named`, `scalar_i64_named`, `scalar_named`, `query_named` or `scan_named`. Supply names without the dollar prefix, including `"1"` and `"3"` for gapped numeric keys. Names use DuckDB's ASCII case folding. Duplicate names are rejected.
- Calls with a parameter slice require every distinct key, including when the slice is empty. Raw SQL calls without a parameter argument can refer to DuckDB session variables. Never interpolate untrusted values into SQL.

## Exact values

`duckdb.Value` owns its data. Reading a cell never returns a pointer to DuckDB memory. SQL casts and target column conversions still follow engine rules.

| DuckDB input or result | Blood representation |
| --- | --- |
| NULL | `.Null`. An untyped bound NULL defaults to INTEGER. Use `?::VARCHAR` or another explicit target when needed. |
| BOOLEAN, signed or unsigned integers up to 64 bits, FLOAT, DOUBLE | `.Bool`, `.Int(i64)`, `.UInt(u64)`, `.Real(f64)`. Binding uses BOOLEAN, BIGINT, UBIGINT and DOUBLE. |
| VARCHAR, BLOB, BIT | `.Text(str)`, `.Bytes(Vec<u8>)`, `.Bit(str)`. Bit input is a nonempty sequence of zeros and ones. Text and bytes preserve embedded NULs. |
| HUGEINT, UHUGEINT | `.HugeInt(duckdb.HugeInt)` with `lower: u64` and `upper: i64`, or `.UHugeInt { upper, lower }` with two unsigned words. Signed values expose `to_i64()` and `to_bigint()`. |
| BIGNUM | `.BigNum { negative, magnitude }` with canonical big-endian magnitude bytes. Zero has one zero byte and a positive sign. |
| DECIMAL | `.Decimal { unscaled, precision, scale }` with a signed `HugeInt` and up to 38 decimal digits |
| UUID | `.Uuid { upper, lower }` with two unsigned words in canonical display order |
| DATE, TIME, TIME_NS, TIMETZ | `.Date` in days since 1970-01-01, `.Time` in microseconds, `.TimeNs` in nanoseconds from midnight, `.TimeTz { micros, offset_seconds }` |
| Timestamp variants | `.TimestampS`, `.TimestampMs`, `.Timestamp`, `.TimestampNs` count seconds, milliseconds, microseconds and nanoseconds from the Unix epoch. `.TimestampTz` and `.TimestampTzNs` represent instants in microseconds and nanoseconds. |
| INTERVAL | `.Interval { months, days, micros }` |
| LIST, ARRAY, TUPLE | `.List`, `.Array`, `.Tuple` containing a vector of values |
| STRUCT, MAP | `.Struct` containing `NamedValue` fields, `.Map` containing `MapEntry { key, value }` pairs |
| ENUM, UNION | Read ENUM as a `.Text` label and UNION as `.Union` containing a boxed active `NamedValue`. Bind the label or member and use an explicit enum cast or `union_value` in SQL. |

Native date and timestamp variants retain DuckDB's positive and negative infinity sentinels (`MAX` and `-MAX` for the corresponding integer width). Time values can reach `24:00:00`. Timestamp seconds and milliseconds must fit DuckDB's internal microsecond range. Use the [Arrow conversion guide](../pkg/arrow/README.md) before crossing formats.

Composite reads and binds support up to 64 nesting levels. List and array elements, map keys and map values each need a single exact non-null type, including matching decimal precision and scale. A nested empty list or null can inherit a type from a sibling. Wholly unresolved slots default to INTEGER. Tuple slots and struct fields may have different types. Empty fixed arrays and structs, duplicate field names and NULL map keys are invalid. Project unsupported types such as GEOMETRY or VARIANT into a supported SQL type explicitly.

## Atomic writes and scoped reads

```blood
test "insert a batch and check it before commit" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE sales(cents BIGINT)")?
        let changed = conn.tx { tx: duckdb.Connection =>
            let stmt = tx.prepare("INSERT INTO sales VALUES (?)")?
            defer duckdb.Statement.close(move stmt)
            let rows: Vec<Vec<duckdb.Value>> = [[.Int(250)], [.Int(500)]]
            let count = stmt.exec_many(rows.view_of())?
            let total: i64 = 0
            tx.each_chunk("SELECT cents FROM sales") { c: duckdb.Cursor =>
                total += c.sum_i64(0)?
                true
            }?
            assert total == 750
            count
        }?
        assert changed == 2
    }
}
```

The callback borrows an immutable connection. A normal return commits. Propagate failures with `?` to roll back. DuckDB can silently roll back an aborted transaction when asked to commit, so the guard checks the session before committing. A failed cleanup preserves the original error and marks the connection unusable. Close it and reconnect.

Use `each_chunk` for a read scoped to the callback. The callback returns `true` to continue or `false` to stop early. Returning or opening a live cursor or Arrow stream (`scan`, `Statement.scan`, `arrow_stream`, `arrow.query`, `arrow.query_prepared`) is blocked inside the guard because it reserves the session; scoped `Statement.each_chunk`, `Statement.query`, and `Statement.scalar` work inside `tx` because they close their cursor before returning. Nested guards are unsupported. DuckDB 2.0.1 has no savepoints. `CHECKPOINT` flushes storage and cannot undo part of a transaction.

The guard and prepared statements reject the transaction control, `EXPLAIN` and `PRAGMA` statement kinds, including `IMPORT DATABASE`. These wrappers can run commands hidden behind the outer statement type. The parser can classify assignments such as `PRAGMA threads=1` as settings. Run query plans on a native connection outside the guard. Keep manual `BEGIN` and `COMMIT` separate from `tx`. Starting a guard inside a manual transaction can abort it, requiring `conn.rollback_if_active()?` before reuse. Scripts execute sequentially and may partially commit outside a guard.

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

`exec_many` performs one prepared execution per parameter set and stops on the first failure. For larger inputs, `ColumnBatch` stages copied chunks for one atomic insert. Write every column in order with the same number of rows, up to `batch.capacity()`, then repeat for each chunk. Binding seals the batch, even if execution later fails. Close it after use. Each table or column name is one literal identifier. A dot is part of the name.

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

## Scan by chunk

```blood
test "sum a million values without materializing rows" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("SET max_streaming_buffer_size = '256KB'")?
        let c = conn.scan("SELECT i AS id FROM range(1000000) t(i)")?
        defer duckdb.Cursor.close(move c)
        let col = c.index_of("id")?
        let total: i64 = 0
        while c.next()? { total += c.sum_i64(col)? }
        assert total == 499999500000
    }
}
```

The optional `SET` tunes DuckDB's queue of unread results on this connection. The client keeps DuckDB's default unless you change it. A smaller queue can reduce peak memory on a long sequential scan, but can limit parallel read-ahead. One large result chunk or an Arrow batch may itself exceed the target. Neither the queue setting nor `memory_limit` caps total process memory. Use `RESET max_streaming_buffer_size` after closing the reader to restore the default. The [streaming benchmark](../bench/README.md#peak-memory-during-a-long-scan) compares both settings.

Row and column indices start at zero. `column_count()`, `column_name(i)?` and `column_type(i)?` work before advancing and on empty results. Resolve names once with `index_of`. Lookups are case-sensitive and reject ambiguous matches. Each `next()?` replaces the current chunk. `row_count()` reports its length.

- `sum_i64(col)?` skips NULLs, yields zero for an all-null BIGINT chunk and rejects a subtotal outside the signed 64-bit range. Choose an accumulator that can hold the full result.
- `copy_i64(col, mut buffer)?` fills a caller-owned slice in one call and rejects NULLs or insufficient capacity before writing.
- `value(row, col)?` copies one cell. `collect()?` advances and consumes the remaining chunks. Call it before the first advance for all rows.

Use `let control = conn.control()?` to monitor a long-running query from another task. The control is copyable, needs no close and does not keep the session open. `control.progress()?` returns `.Some(duckdb.Progress { percentage: f64, processed: u64, total: u64 })`; only its `percentage` field is `-1` when unavailable. Enable `enable_progress_bar` for progress tracking. `control.interrupt()?` targets the current operation on the session and returns `true`. Once the session has ended they return `.None` and `false`. Coordinate cancellation before reusing the connection.

For typed queries see [Blood SQL](../pkg/sql-duckdb/README.md). For columnar interchange see [Arrow](../pkg/arrow/README.md). The native driver has no dependency on either adapter.
