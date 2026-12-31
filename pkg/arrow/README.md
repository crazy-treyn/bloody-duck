# duckdb.arrow

> [!WARNING]
> **duckdb.arrow is experimental and pre-1.0 (`v0.2.2`) — do not use in production.** This adapter targets Blood 0.0.28 and DuckDB 2.0.1; Blood is in early pre-alpha. These interfaces can change without backward compatibility. Pin your dependencies and keep backups of important data.

Install Blood's `arrow` package and `duckdb.arrow` from the [same release tag](https://github.com/crazy-treyn/bloody-duck#optional-adapters) as `duckdb` (pass both `--name duckdb.arrow` and `--allow-ffi` so the package name matches `package.blood` and FFI calls to `duckdb.Engine` are permitted):

```sh
blood pkg add arrow
blood pkg add github:crazy-treyn/bloody-duck@v0.2.2 --path pkg/arrow --name duckdb.arrow --allow-ffi
```

It uses DuckDB 2.0.1’s v2 Arrow execution API and Blood’s `arrow` package. No IPC serialization is required for queries or appends.

## Choose what to keep

| Method | Use it when | Lifetime |
| --- | --- | --- |
| `reader.next_view()?` | Scan, aggregate or inspect selected columns without copying their data buffers | Finish using the batch and columns before advancing or closing the reader |
| `column.dictionary_keys()?` | Keep nullable dictionary indices for each row without copying the dictionary | Owned `Vec<Option<u64>>` |
| `column.utf8_values()?` | Keep nullable UTF-8 strings from a UTF-8/LargeUtf8 column or dictionary | Owned `Vec<Option<str>>` |
| `column.to_array()?` | Retain one column and all of its children | Owned `arrow.Array` |
| `reader.next_batch()?` | Save, pass on, append or serialize all columns | Owned `arrow.RecordBatch` |
| `reader.write_ipc_stream(options) { bytes => ... }?` | Stream Arrow IPC frames directly to a `\|[u8]\| -> () fails E` callback (`options: arrow.IpcWriteOptions`) with bounded O(1 batch) memory | Returns total rows written |

Each call to either `next_*` method advances to the next batch. You can alternate them on the same reader. Both return `.None` after the last batch. Use `reader.schema()` before reading to inspect fields, including for an empty result; schema fields preserve DuckDB's Arrow `nullable` flag.

### Borrow the current batch

```blood
test "sum nested values without copying buffers" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let reader = duckdb.arrow.query(mut conn, "SELECT [i, NULL, i+1] AS xs FROM range(10) t(i)", 4)?
        defer duckdb.arrow.Reader.close(move reader)
        let total: i64 = 0
        while reader.next_view()? is .Some(batch) {
            let xs = batch.column(0)?
            let items = xs.child(0)?
            total += (items.sum_i64()? ?? 0)
        }
        assert total == 100
    }
}
```

`column.visit` gives your callback a typed `duckdb.arrow.ArrayView` on the calling thread. The validity, offsets and payload slices point into the current DuckDB Arrow array. The callback can update captured state or return an owned result. Blood refuses to let a borrowed slice leave the callback. The adapter allocates small path and schema descriptors. DuckDB can still allocate or convert data while constructing its Arrow result.

```blood
test "count long labels in borrowed UTF-8" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let reader = duckdb.arrow.query(mut conn, "SELECT * FROM (VALUES ('duck'), (NULL), ('db')) t(label)", 64)?
        defer duckdb.arrow.Reader.close(move reader)
        let count: u64 = 0
        while reader.next_view()? is .Some(batch) {
            let labels = batch.column(0)?
            labels.visit { data: duckdb.arrow.ArrayView =>
                let .Binary(text) = data else { assert false; return }
                for i in 0..text.len() {
                    if text.is_valid(i) && text.bytes_at(i).len > 2 { count += 1 }
                }
            }?
        }
        assert count == 1
    }
}
```

For a decoder that fails with `arrow.Error`, return `try decode(view)` inside `column.try_visit`. It propagates that error after the callback finishes. For an application-specific error, return the same `try` expression from `column.visit`, then apply `?` to the returned `Result`.

Use `column.data_type()` for the logical type and `column.len()` for the physical length. For BIGINT, `sum_i64()` uses wrapping arithmetic and `min_i64()` and `max_i64()` return the extrema. For DOUBLE, use `sum_f64()`. These methods skip nulls, return `.None` for empty or all-null columns and reject other types with `arrow.Error.TypeMismatch`.

`column.null_count()` counts nulls in the current column. For a dictionary it counts null keys. For a list it counts null lists. Use the child column to count null items.

```blood
test "compute routine stats without copying buffers" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let reader = duckdb.arrow.query(mut conn, """
            SELECT CASE WHEN i%2 = 0 THEN NULL ELSE i END AS n, i::DOUBLE AS reading
            FROM range(5) t(i)
        """, 8)?
        defer duckdb.arrow.Reader.close(move reader)
        let .Some(batch) = reader.next_view()? else { assert false; return }
        let n = batch.column(0)?
        let reading = batch.column(1)?
        assert n.sum_i64()? == .Some(4)
        assert n.min_i64()? == .Some(1) && n.max_i64()? == .Some(3)
        assert n.null_count()? == 3
        assert reading.data_type() is .Float64 && reading.sum_f64()? == .Some(10.0)
    }
}
```

| View | Interpretation |
| --- | --- |
| `.Primitive(p)`, `.Boolean(bits)`, `.Binary(bytes)`, `.FixedSizeBinary(bytes)` | Blood Arrow views. Check validity before reading any value. Narrow decimals keep their 4- or 8-byte physical width. |
| `.List { offsets, nulls }` | The half-open range for row `i` runs from offset `i` to offset `i + 1` in `column.child(0)?`. Large lists use 64-bit offsets. |
| `.FixedSizeList(nulls)` | Each row occupies the declared number of positions in `column.child(0)?`, including null parents. |
| `.Struct(nulls)` | `column.child(i)?` has one entry per parent row in field order. Apply the parent’s validity when interpreting a child. |
| `.Dictionary(keys)` | A valid key selects an entry in `column.dictionary()?`. Use the schema’s signedness and key width. |
| `.Null` | All values are null. |

Children are physical arrays. Check the parent mask before interpreting any child range. For example, summing a flattened list child visits every stored element. It loses the distinction between empty and null lists.

Dictionary labels can be paired with their row keys as owned values. `dictionary()?.utf8_values()?` accepts UTF-8 or LargeUtf8 dictionary values and returns `.None` for null entries, keeping empty strings as `.Some("")`. It rejects binary values and unrelated types with `arrow.Error.TypeMismatch`. Invalid UTF-8 fails validation before a string is returned. Both vectors remain valid after advancing or closing the reader.

```blood
test "pair dictionary ENUM keys with owned UTF-8 labels" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TYPE fruit AS ENUM('café', '東京')")?
        let labels = {
            let reader = duckdb.arrow.query(mut conn, """
                SELECT CASE WHEN i=0 THEN NULL WHEN i=1 THEN 'café'::fruit ELSE '東京'::fruit END AS fruit
                FROM range(3) t(i)
            """, 8)?
            defer duckdb.arrow.Reader.close(move reader)
            let .Some(batch) = reader.next_view()? else { assert false; return }
            let fruit = batch.column(0)?
            let keys = fruit.dictionary_keys()?
            let names = fruit.dictionary()?.utf8_values()?
            let labels: Vec<Option<str>> = []
            for key in keys {
                match key {
                    .Some(k) => labels.push(names[k].clone())
                    .None => labels.push(.None)
                }
            }
            labels
        }
        assert labels.len() == 3 && labels[0] == .None
        assert labels[1] == .Some("café") && labels[2] == .Some("東京")
    }
}
```

### Own a record batch

`next_batch` copies each column into Blood-owned Arrow buffers. The batch remains valid after the reader is closed.

```blood
test "sum in Arrow" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let stmt = conn.prepare("SELECT i FROM range(?) t(i)")?
        defer duckdb.Statement.close(move stmt)
        let reader = duckdb.arrow.query_prepared(mut stmt, [.Int(1000)], 128)?
        defer duckdb.arrow.Reader.close(move reader)

        let total: i64 = 0
        while reader.next_batch()? is .Some(batch) {
            total += (arrow.sum_i64(batch.column(0))? ?? 0)
        }
        assert total == 499500
    }
}
```

For trusted SQL without parameters, use `duckdb.arrow.query(mut conn, sql, batch_size)?`. Zero selects DuckDB's default of 131,072 rows. A nonzero size caps the number of rows per batch. Large values or strings can still use substantial memory. The reader pins the session and occupies its execution slot until drained or closed. Always defer its close. Closing early cancels unread work, so prefer read-only statements. Open readers outside `Connection.tx`. Use the native `each_chunk` for scoped reads inside a transaction.

A failed fetch prevents more reads. Close the reader and start a fresh query. Owned conversion validates the entire batch and fails the reader if a column is invalid. Borrowed access is lazy. An error visiting a single column leaves the other columns available.

### Supported layouts

- Both read paths support null, booleans, signed and unsigned 8–64-bit integers, 32/64-bit floats, UTF-8, binary, fixed-size binary, date32, time64, timestamps and decimals through precision 38. Owned reads sign-extend Arrow 1.5 decimal32 and decimal64 to decimal128.
- Lists, large lists, fixed-size lists, structs and dictionaries can be nested. DuckDB exports `ENUM` as dictionary-encoded labels. Both paths accept 32- and 64-bit string and list offsets. Blood Arrow limits nesting to 64 levels.
- Cast unsupported types such as maps, unions and intervals before export. The reader rejects extension metadata, nonzero array offsets, list views and string/binary views. Use DuckDB’s default `arrow_output_version` for ordinary buffers.

### Preserve exact values

The reader and writer preserve nulls and accept only temporal values that both systems can represent. Both directions reject DuckDB's infinity sentinels.

- Dates must fall within ±2,147,483,646 days of the Unix epoch.
- Second and millisecond timestamps must fit in signed microseconds, even without a timezone.
- Microsecond and nanosecond timestamps reject `std.i64.MAX` and `-std.i64.MAX`. The distinct value `std.i64.MIN` is a finite instant and round-trips exactly.
- Times must be at least `00:00:00` and strictly before `24:00:00`.

An owned read fails on the first affected batch. A borrowed visitor checks temporal values in the selected leaf before invoking your callback. To retain DuckDB infinities or `24:00:00`, use the native client or cast the column to `VARCHAR`. An append checks every temporal value in the active slice before issuing the first insert.

DuckDB controls the [Arrow export format](https://github.com/duckdb/duckdb/blob/v2.0.1/src/common/arrow/arrow_converter.cpp). Its default settings apply these conversions before the reader sees the data.

| SQL type | What to expect |
| --- | --- |
| `HUGEINT`, including `sum(BIGINT)`, and `UHUGEINT` | Both carry the same `d:38,0` format. The reader rejects it because signedness is ambiguous and values can exceed 38 digits. Use `sum(cents)::DECIMAL(38,0)` when it fits, cast to `VARCHAR` for all digits, or use the native client. |
| `TIME WITH TIME ZONE` | DuckDB emits the local time as `Time64` **without the offset**. Use `t::VARCHAR` or the native `duckdb.Value.TimeTz` to preserve the offset. |
| `TIMESTAMPTZ`, `TIMESTAMPTZ_NS` | Arrow stores the instant and DuckDB's session timezone. A timezone label is shared by the entire column. |
| `BIT` | The default binary export includes a padding byte. Use `flags::VARCHAR` when writing the original bit sequence back into a BIT column. |
| `UUID`, `JSON` | The default export is text. Cast to the intended SQL type on insertion. |

`SET arrow_lossless_conversion=true` is a database-wide option in DuckDB 2.0.1. It makes DuckDB encode several types, including `TIMETZ` and booleans, with Arrow extension metadata. The reader rejects these layouts. The adapter leaves the setting untouched.

## Append an owned RecordBatch

`duckdb.arrow.append(conn, table, batch)?` inserts into an existing table and returns the number of rows changed. To target a specific schema or attached catalog, use `duckdb.arrow.append_into(conn, duckdb.TableRef { catalog: ..., schema: "raw", table: "measurements" }, batch)?`. The batch is borrowed for the duration of the call and remains available for reuse. In `append`, the table argument is one quoted identifier (a dot in it is a literal dot). Column names are individually quoted and matched by name, so the destination order can differ from the input.

```blood
test "append an Arrow batch after closing its reader" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE measurements(label VARCHAR, n BIGINT)")?
        let batch = {
            let reader = duckdb.arrow.query(mut conn, "SELECT i AS n, 'lab' AS label FROM range(300) t(i)", 512)?
            defer duckdb.arrow.Reader.close(move reader)
            let .Some(b) = reader.next_batch()? else { assert false; return }
            b
        }
        let inserted = conn.tx { tx: duckdb.Connection =>
            duckdb.arrow.append(tx, "measurements", batch)?
        }?
        assert inserted == 300
        assert conn.scalar_i64("SELECT count(*) FROM measurements WHERE label = 'lab'")? == 300
    }
}
```

Every supported nonempty batch executes **one atomic INSERT**, including mixed text, binary, temporal and decimal columns. The adapter stages the whole batch in a DuckDB collection. If a late row violates a constraint, the statement leaves no partial rows. Use `conn.tx` for atomicity across several appends. Split large inputs into smaller batches to bound staging memory.

Input accepts the primitive and nested layouts above, plus date64 and time32. Struct field names must be unique under DuckDB’s ASCII case folding. Dictionary keys can be signed or unsigned integers of any supported width. The writer resolves the keys to their values, skipping null keys and masked parents. Fixed-size binary maps to BLOB. Empty structs, zero-width fixed lists, Arrow extensions and durations are unsupported.

For one write, the layout is limited to 65,535 slots after fixed-array expansion. The product of fixed-list widths along a path must be at most 16,384. A single chunk may address up to 33,554,432 child positions per vector. Selecting noncontiguous primitive or binary values uses a scratch buffer limited to 256 MiB per gather. Use smaller batches for wide or deeply nested inputs.

Sliced arrays and independent validity offsets are supported. The adapter copies buffers into DuckDB-owned vectors without registering foreign buffers or running Blood callbacks on engine threads. It validates inputs before executing the insert. Destination casts and constraints use DuckDB's SQL rules. Empty batches still execute a zero-row insert so missing tables, unknown columns, and read-only destinations are rejected before returning zero.

- Decimal scale must be between zero and the declared precision. Values stay as exact integers throughout binding.
- Date64 values must represent whole days within DuckDB's DATE range. Time32 values are widened to microseconds. Time64 retains its microsecond or nanosecond resolution.
- Timestamps without a timezone retain the Arrow unit. With a nonempty timezone, seconds and milliseconds are widened to microseconds with overflow checks. DuckDB stores the instant in `TIMESTAMPTZ` or `TIMESTAMPTZ_NS` and uses its session timezone when displaying it. Store the source timezone separately if the label matters.

From a source checkout of the repository (not the installed package), run `./scripts/with-duckdb.sh blood test --release pkg/arrow` from the repository root.
