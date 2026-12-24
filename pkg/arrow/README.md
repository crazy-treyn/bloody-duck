# DuckDB and Blood Arrow

## Export query results

`duckdb.arrow` runs SQL through DuckDB 2.0.1's Arrow result API. Each call to `next_batch` copies one batch of flat column buffers into an owned Blood `arrow.RecordBatch`. No per-row C calls or IPC serialization are needed. The batch stays valid after advancing or closing the reader.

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

- `reader.schema()` borrows the output schema even when the result is empty. Fields are conservatively nullable.
- `reader.next_batch()?` returns `.None` at end of stream. It can fail with `duckdb.Error` or `arrow.Error`. After a failed batch the reader rejects further reads. Close it and start a fresh query.
- Supported layouts include nulls, booleans, signed and unsigned 8–64-bit integers, 32/64-bit floats, UTF-8, binary, date32, time64, timestamps and decimals with precision up to 38. The reader widens Arrow 1.5 decimal32 and decimal64 to Blood's decimal128 while preserving their precision and scale.
- Nested, dictionary-encoded, extension-metadata, string/binary view and nonzero-offset layouts are rejected. Cast unsupported columns in the query. Use DuckDB's default `arrow_output_version` for ordinary binary buffers.

### Preserve exact values

The reader and writer preserve nulls and accept only temporal values that both systems can represent. Both directions reject DuckDB's infinity sentinels.

- Dates must fall within ±2,147,483,646 days of the Unix epoch.
- Second and millisecond timestamps must fit in signed microseconds, even without a timezone.
- Microsecond and nanosecond timestamps reject `std.i64.MAX` and `-std.i64.MAX`. The distinct value `std.i64.MIN` is a finite instant and round-trips exactly.
- Times must be at least `00:00:00` and strictly before `24:00:00`.

A read fails on the first affected batch. To retain DuckDB infinities or `24:00:00`, use the native client or cast the column to `VARCHAR`. An append checks every temporal value in the active slice before issuing the first insert.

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

`duckdb.arrow.append(conn, table, batch)?` inserts into an existing table and returns the number of rows changed. The batch is borrowed for the duration of the call and remains available for reuse. The table argument is one quoted identifier. A dot in it is a literal dot. Column names are individually quoted and matched by name, so the destination order can differ from the input.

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

Input supports nulls, booleans, signed and unsigned 8–64-bit integers, 32/64-bit floats, UTF-8 and binary (both offset widths), dates, times, timestamps and decimal128. Sliced arrays and independent validity offsets are supported. The adapter copies buffers into DuckDB-owned vectors without registering foreign buffers or running Blood callbacks on engine threads. It validates inputs before executing the insert. Destination casts and constraints use DuckDB's SQL rules. An empty batch returns zero after input validation without checking the destination.

- Decimal scale must be between zero and the declared precision. Values stay as exact integers throughout binding.
- Date64 values must represent whole days within DuckDB's DATE range. Time32 values are widened to microseconds. Time64 retains its microsecond or nanosecond resolution.
- Timestamps without a timezone retain the Arrow unit. With a nonempty timezone, seconds and milliseconds are widened to microseconds with overflow checks. DuckDB stores the instant in `TIMESTAMPTZ` or `TIMESTAMPTZ_NS` and uses its session timezone when displaying it. Store the source timezone separately if the label matters.

Run `./scripts/with-duckdb.sh blood test --release pkg/arrow` from the repository root.
