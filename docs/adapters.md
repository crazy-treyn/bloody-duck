# Adapters: Blood SQL and Arrow

A guide and API reference for choosing and combining the three native packages: `duckdb` (core driver), `duckdb.arrow` (Arrow interchange), and `duckdb.sql` (Blood `sql.Db` adapter).

This project is experimental and pre-1.0 (`v0.2.2`). It is pinned to Blood 0.0.30 and DuckDB 2.0.1.

The native `duckdb` driver has no dependency on either adapter. Add only the adapters your application needs.

## Choose a package

| Package | Namespace | Use it for | Extra grants / deps | Trade-offs |
| --- | --- | --- | --- | --- |
| `duckdb` | `duckdb` | Full control: prepared statements, named params, `Connection.tx`, exact `Value`, `Cursor` chunk scans, `ColumnBatch`/`column_tree`, `Control`, `describe` | `--allow-ffi` | Lowest overhead; manual linear resource management. |
| `duckdb.arrow` | `duckdb.arrow` | Zero-copy borrowed Arrow views (`next_view`), owned `arrow.RecordBatch` reads (`next_batch`), and atomic batch appends (`append`) without IPC serialization | `--allow-ffi`; also install `arrow` when referencing `arrow.*` directly | No `HUGEINT`/`UHUGEINT` (`d:38,0`), `MAP`, `UNION`, `INTERVAL`, or extension metadata. |
| `duckdb.sql` | `duckdb.sql` | Applications already using Blood's `sql.Db` interface (`sql"..."`, `@derive(sql.Row)`, `sql.tx`) | `--allow-ffi --caps Clock`; also install `sql --caps Clock` | Materializes rows; no plan cache; owns a separate database and one connection, so queries run one at a time; narrow value decoding. |

For install commands, see [optional adapters](../README.md#optional-adapters). Keep `duckdb`, `duckdb.arrow`, and `duckdb.sql` on the same release tag (for example `@v0.2.2`) or exact commit SHA (from `blood pkg info duckdb --json`).

Key session rule: `duckdb.sql.Memory` and `duckdb.sql.Open(path)` open their own `duckdb.Database` and `duckdb.Connection` inside a `std.sync.Mutex<State>`. They do **not** share tables or connections with `duckdb.Engine` handles opened via `duckdb.open_memory()`. That one connection runs queries one at a time, even when several tasks share the layer. For parallel queries [use the native driver](native-guide.md#run-queries-in-parallel). A file opened via `duckdb.sql.Open(path)` follows the same canonical-path duplicate-open restriction as `duckdb.open(path)`.

## Arrow adapter (`duckdb.arrow`)

`duckdb.arrow` uses DuckDB 2.0.1's v2 Arrow execution API directly—no IPC serialization is performed for queries or appends.

### API reference

| Type / Function | Needs / Fails | Description |
| --- | --- | --- |
| `duckdb.arrow.Reader` | linear | Owns the active Arrow stream and pins the connection until closed. |
| `query(mut conn: duckdb.Connection, sql: str, batch_size: u64) -> Reader` | `duckdb.Engine` / `duckdb.Error` | Runs trusted SQL (`batch_size = 0` uses DuckDB's default of 131,072 rows). Open outside `Connection.tx`. |
| `query_prepared(mut stmt: duckdb.Statement, params: [duckdb.Value], batch_size: u64) -> Reader` | `duckdb.Engine` / `duckdb.Error` | Parameterized Arrow query. Open outside `Connection.tx`. |
| `Reader.schema(reader) -> view arrow.Schema` | none | Schema metadata before or after reading (preserves DuckDB's Arrow field `nullable` flag). |
| `Reader.next_view(mut r) -> Option<BatchView>` | `duckdb.Engine` / `duckdb.Error` | Advances and borrows the current batch synchronously (zero-copy). Finish views before advancing or closing. |
| `Reader.next_batch(mut r) -> Option<arrow.RecordBatch>` | `duckdb.Engine` / `duckdb.Error, arrow.Error` | Advances and copies the batch into Blood-owned Arrow buffers that survive closing the reader. |
| `Reader.write_ipc_stream(mut r, options, sink) -> u64` | `duckdb.Engine` / `duckdb.Error, arrow.Error, E` | Streams Arrow IPC frames batch-by-batch into a `\|[u8]\| -> () fails E` callback (`options: arrow.IpcWriteOptions`) with O(1 batch) memory and returns total rows written. |
| `Reader.close(move r)` | `duckdb.Engine` | Interrupts an unfinished stream, consumes and closes the reader, and releases the connection slot. |
| `BatchView.num_rows()` / `num_columns()` / `schema()` / `column(i) -> ColumnView` | `column` fails `duckdb.Error` | Inspect the borrowed batch. |
| `ColumnView.len()` / `data_type()` / `child(i)` / `dictionary()` / `to_array()` / `visit<T>(body)` | Child and dictionary access and `visit` can fail with `duckdb.Error`. `to_array` can also fail with `arrow.Error`. | `visit` passes a borrowed [ArrayView](../pkg/arrow/README.md#borrow-the-current-batch). `to_array` returns an owned column. |
| `ColumnView.dictionary_keys() -> Vec<Option<u64>>` | `duckdb.Engine` / `duckdb.Error, arrow.Error` | Copy checked dictionary indices. A null key becomes `.None`. Use `column.dictionary()?` for the values. |
| `ColumnView.utf8_values() -> Vec<Option<str>>` | `duckdb.Engine` / `duckdb.Error, arrow.Error` | Copy nullable UTF-8 or large UTF-8 strings. Pair `column.dictionary()?.utf8_values()?` with the keys to retain labels. |
| `ColumnView.try_visit<T>(body) -> T` | `duckdb.Engine` / `duckdb.Error, arrow.Error` | Return `Result<T, arrow.Error>` from a checked decoder. The method propagates the error after the visit. |
| `ColumnView.null_count() -> u64` | `duckdb.Engine` / `duckdb.Error` | Counts the current column's nulls, including null keys for dictionary arrays. Each child has its own mask. |
| `ColumnView.sum_i64()`, `min_i64()`, `max_i64()`, `sum_f64()` | `duckdb.Engine` / `duckdb.Error, arrow.Error` | Read valid BIGINT or DOUBLE values in the current batch. Empty and all-null columns return `.None`. The integer sum wraps on overflow. |
| `append(conn: duckdb.Connection, table: str, batch: arrow.RecordBatch) -> u64` | `duckdb.Engine` / `duckdb.Error` | Borrows `batch` and executes one atomic `INSERT` matching columns **by name**. Empty batches still validate destination table, columns, and write permissions before returning `0`. |
| `append_into(conn: duckdb.Connection, target: duckdb.TableRef, batch: arrow.RecordBatch) -> u64` | `duckdb.Engine` / `duckdb.Error` | Same atomic `INSERT`, targeting a schema- or catalog-qualified table (`"catalog"."schema"."table"`). |

After any failed batch or sink error, `next_view`, `next_batch`, and `write_ipc_stream` fail with `"Arrow reader cannot resume after a failed batch"` until the reader is closed.

### Supported layouts, temporal rules, and limits

- **Reads:** null, boolean, signed/unsigned 8–64-bit ints, f32/f64, utf8/large utf8, binary/large binary, fixed-size binary, date32, time64, timestamps, decimals up to precision 38 (owned reads widen decimal32/64 to decimal128; views keep physical width), lists, large lists, fixed-size lists, structs, dictionaries (`ENUM`), up to 64 nesting levels. Rejects extension metadata, nonzero array offsets, list views, and string/binary views.
- **Temporal limits:** dates within `±2,147,483,646` days; second/millisecond timestamps must fit in signed microseconds; microsecond/nanosecond timestamps reject `±i64.MAX` (allow `i64.MIN`); times must be in `[00:00:00, 24:00:00)`.
- **Export caveats:** `HUGEINT`/`UHUGEINT` export as ambiguous `d:38,0` and are rejected (`"Unsupported Arrow format d:38,0 for HUGEINT or UHUGEINT. Cast to DECIMAL(38,0) when in range or VARCHAR for all digits."`); `TIMETZ` drops its offset; `TIMESTAMPTZ` shares a single session timezone label; `BIT` includes a padding byte; `UUID`/`JSON` export as text. `SET arrow_lossless_conversion=true` emits extension metadata that the reader rejects.
- **Append limits:** accepts the read layouts plus `date64` (whole days only) and `time32`; `fixed_size_binary` maps to `BLOB`; struct field names must be unique under ASCII case folding. Limits: `1..65,535` columns, `<= 65,535` expanded slots after fixed-array expansion, fixed-list width product `<= 16,384`, child positions `<= 33,554,432` per chunk (`MAX_CHILD_ROWS`), gather scratch `<= 256 MiB` (`MAX_GATHER_BYTES`). Empty structs, zero-width fixed lists, Arrow extensions, and durations are unsupported.

```blood
test "adapters guide: read borrowed Arrow view and append owned batch" {
    provide { duckdb.Engine } {
        let db = duckdb.open_memory()?
        defer duckdb.Database.close(move db)
        let conn = db.connect()?
        defer duckdb.Connection.close(move conn)
        let _ = conn.exec("CREATE TABLE copy_out(label VARCHAR, n BIGINT)")?

        let batch = {
            let reader = duckdb.arrow.query(mut conn, "SELECT i AS n, 'ok' AS label FROM range(10) t(i)", 16)?
            defer duckdb.arrow.Reader.close(move reader)
            let .Some(b) = reader.next_batch()? else { assert false; return }
            b
        }
        assert duckdb.arrow.append(conn, "copy_out", batch)? == 10

        let check = duckdb.arrow.query(mut conn, "SELECT n FROM copy_out", 16)?
        defer duckdb.arrow.Reader.close(move check)
        let total: i64 = 0
        while check.next_view()? is .Some(view) {
            total += (view.column(0)?.sum_i64()? ?? 0)
        }
        assert total == 45
    }
}
```

For full Arrow usage and nested examples, see [pkg/arrow/README.md](../pkg/arrow/README.md).

## SQL adapter (`duckdb.sql`)

`duckdb.sql` provides Blood's `sql.Db` capability alongside `duckdb.sql.Diagnostics` using dialect `.Duckdb`.

### Capabilities and layers

| Item | Signature | Notes |
| --- | --- | --- |
| `duckdb.sql.Diagnostics` | `pub service Diagnostics { fn last_error() -> Option<duckdb.Error> }` | Returns the last native error on this layer. Shared across callers; local Blood decode failures do not update it; successful queries leave the previous error intact. |
| `duckdb.sql.Memory` | `pub layer Memory: sql.Db, Diagnostics needs { duckdb.Engine } fails { sql.Error }` | Opens its own in-memory DuckDB database and connection. |
| `duckdb.sql.Open(path: str)` | `pub layer Open(path: str): sql.Db, Diagnostics needs { duckdb.Engine } fails { sql.Error }` | Opens `path` and closes the `Database` handle after retaining the connection. Subject to duplicate-open rules. |
| `duckdb.sql.OpenWith(path: str, config: duckdb.Config)` | `pub layer OpenWith(path: str, config: duckdb.Config): sql.Db, Diagnostics needs { duckdb.Engine } fails { sql.Error }` | Opens `path` with explicit `duckdb.Config` settings. |
| `duckdb.sql.OpenReadOnly(path: str)` | `pub layer OpenReadOnly(path: str): sql.Db, Diagnostics needs { duckdb.Engine } fails { sql.Error }` | Opens an existing `path` with `duckdb.open_read_only` (`read_only: true`, `external_access: false`). |

### Transactions, parameters, and error mapping

- **Transaction modes:** Only `ReadOnly` sends `BEGIN TRANSACTION READ ONLY`; all other modes send the same plain `BEGIN TRANSACTION`.
- **Nesting and active state:** DuckDB 2.0.1 has no savepoints; `run_savepoint` fails with `sql.Error.Usage`. Nesting through `sql.InTx`/`sql.tx` fails with `sql.Error.Usage` before issuing SQL. A second direct `Db.begin` on the same adapter layer while a transaction is active returns `sql.Error.Busy`. Requests outside an active transaction return `sql.Error.Busy`; stale IDs or IDs from another layer return `sql.Error.Transaction` (even for an empty batch).
- **Commit failure recovery:** On `COMMIT` failure, the adapter tries `rollback_if_active()` to reset state; if rollback fails, it marks the transaction failed and records the error.
- **Guarded SQL:** `exec_script` and batches pre-check every statement before the first write and reject transaction control, `EXPLAIN`, and `PRAGMA` with `sql.Error.Usage` (DuckDB may classify assignments like `PRAGMA threads=1` as settings and allow them; `PRAGMA version` is rejected).
- **Parameters and decoding:** Supports `sql.Val` `Null`, `Int`, `Real`, `Bool`, `Text`, and `Bytes` (`.Ext` returns `Usage`). Results decode `UInt > i64.MAX`, out-of-range `HugeInt`/`UHugeInt`, decimals, temporals, and composites as `sql.Error.Decode`. Native materialization failures (such as `GEOMETRY` or `VARIANT`) surface as `sql.Error.Usage` and populate `Diagnostics.last_error()`.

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

```blood
@derive(sql.Row)
priv struct AdapterSale {
    pub name: str
    pub cents: i64
}

test "adapters guide: typed query with duckdb.sql" {
    provide { duckdb.Engine, duckdb.sql.Memory } {
        sql.exec_script("CREATE TABLE sales(name VARCHAR, cents BIGINT)")?
        let name = "O'Brien"
        let cents: i64 = 250
        assert sql"INSERT INTO sales VALUES ($name, $cents)".exec()? == 1
        let sale = sql"SELECT name, cents FROM sales WHERE name = $name".query_one<AdapterSale>()?
        assert sale.name == name && sale.cents == cents
    }
}
```

## Combining all three packages

See [tests/consumer/main.blood](../tests/consumer/main.blood) for a complete external application that exports Parquet with `duckdb`, queries it with `duckdb.sql`, and round-trips nested Arrow batches with `duckdb.arrow`. Statically linked core functions, ICU, JSON, and Parquet extensions are registered automatically when the first database opens.

## Next

- [Native guide](native-guide.md)
- [Native API reference](native-api.md)
- [Errors and troubleshooting](errors.md)
- [pkg/arrow/README.md](../pkg/arrow/README.md)
- [pkg/sql-duckdb/README.md](../pkg/sql-duckdb/README.md)
