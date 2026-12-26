# Benchmarks

## Analytical queries in Blood, Go and Rust

We ran all 22 queries from [DuckDB’s TPC-H extension](https://duckdb.org/docs/stable/core_extensions/tpch) against one scale factor 1 database with 6,001,215 line items. DuckDB’s generator differs from the official specification. These are local timings for a TPC-H-derived workload, not audited TPC-H results.

| Client | Median for 22 queries | Fastest to slowest |
| --- | ---: | ---: |
| Blood | 1.603 s | 1.578–1.684 s |
| Go | 1.625 s | 1.604–1.655 s |
| Rust | 1.642 s | 1.616–1.669 s |

Each time is the sum of Q1 through Q22 in one warm pass. The median and range cover six passes per client. The [raw measurements](tpch-ns.json) list nanoseconds in query order. These queries spend much of their time inside the same engine, so small differences say little about client overhead.

Each client runs the SQL returned by `tpch_queries()` on one connection with a single DuckDB thread. Timing starts before submitting or preparing each query and stops after consuming and closing its result. [Blood](tpch.blood) counts rows by cursor chunk. [Go](tpch.go) and [Rust](tpch.rs) iterate rows with their respective drivers. The test includes the drivers’ normal iteration costs and skips application-level field extraction. It excludes data generation, opening the database and printing.

### Run the analytical queries

Use the [lookup benchmark prerequisites](#reproduce-the-comparison) plus the DuckDB 2.0.1 CLI on your path. Allow space for a temporary database and the compiler caches. The first run needs network access for dependencies and the `tpch` extension.

```sh
BENCH_CPU=2 python3 bench/tpch.py
```

We used the same machine, toolchains and shared DuckDB 2.0.1 library as the [lookup comparison](#point-lookups-in-blood-go-and-rust). The [runner](tpch.py) generates one database with `CALL dbgen(sf=1)`. Before timing, it compares the CLI’s ordered results with `tpch_answers()` field by field, allowing relative or absolute numeric error up to 1e-10. The client runs check row counts for every query, including warmups.

The runner tries all six client orders sequentially. Each process executes Q1 through Q22 twice, discarding its first pass. Results go to `build/tpch-ns.json`.

## Point lookups in Blood, Go and Rust

How much time does it take to fetch 64 prices by primary key? We ran the [Blood lookup workload](workloads.blood) with [duckdb-go](lookup.go) and [duckdb-rs](lookup.rs) on the same Linux machine. Each client used one connection, one DuckDB thread and the same shared DuckDB 2.0.1 library.

| Client | Reuse, median | Reuse, p95 | Prepare each time, median | Prepare each time, p95 |
| --- | ---: | ---: | ---: | ---: |
| Blood | 16.891 ms | 18.179 ms | 35.323 ms | 37.352 ms |
| Go | 19.647 ms | 21.648 ms | 39.273 ms | 46.922 ms |
| Rust | 17.428 ms | 18.359 ms | 34.889 ms | 36.451 ms |

Times include binding a BIGINT key, executing the query, reading a BIGINT result and checking it against the expected price. The **prepare each time** path also prepares and closes a statement for every lookup. The **reuse** path prepares once before timing. The database, table and index are created before timing.

```sql
CREATE TABLE catalog(id BIGINT PRIMARY KEY, price BIGINT);
INSERT INTO catalog SELECT i, i * 7 + 9 FROM range(8192) t(i);
SELECT price FROM catalog WHERE id = ?;
```

Each batch uses the same 64 keys, `(127 * i + 61) % 8192` for `i` from 0 through 63. Blood uses its scalar helpers, Go uses `database/sql` with a dedicated connection and `QueryRowContext().Scan()`, and Rust uses `Statement::query_row`. The timings include each driver's result handling and the shared engine's work. They cover warm, in-memory point lookups only. Scans, joins, concurrent queries, bulk writes and file access can behave differently.

### Reproduce the comparison

On Linux x86-64, install the [native build tools](../README.md#build-from-source), Python 3.9+, Go with cgo, Rust with Cargo and a C compiler. Run from the repository root. Choose an available logical CPU in place of 2, or omit `BENCH_CPU` to let Linux schedule the clients.

```sh
BENCH_CPU=2 python3 bench/compare.py
```

The [runner](compare.py) downloads dependencies, builds release binaries and checks with `ldd` that all three load the pinned engine. It runs all six client orderings sequentially, starting a fresh process for each client. Each process alternates which path runs first, discards three warmups per path and records 24 batches per path. The table reports the median and nearest-rank p95 across 144 batches per cell. The runner writes nanoseconds per batch to `build/lookup-ns.json`. Compare with the [recorded samples](lookup-ns.json).

Recorded on an Intel Core i7-10610U running Linux, pinned to logical CPU 2, with Blood 0.0.23, Go 1.27.5 ([duckdb-go v2.20001.0](https://github.com/duckdb/duckdb-go/releases/tag/v2.20001.0)) and Rust 1.100.1 ([duckdb-rs v1.20001.0](https://github.com/duckdb/duckdb-rs/releases/tag/v1.20001.0)). The runner pins the client versions. Transitive dependencies can change between builds.

## Compile and edit times

Run [compile.py](compile.py) on Linux x86-64 with the project's build dependencies, Python 3 and binutils. The default runs three trials for each profile. A shorter invocation focuses on the static development loop.

```sh
./bench/compile.py
./bench/compile.py --mode static --profile dev --samples 1
```

The script copies the workspace into a temporary directory, fetches the locked packages, prepares the requested DuckDB libraries and removes the copy on exit. It leaves the working tree untouched. Each trial uses a fresh Blood database, object cache and output path.

- **Clean** measures the first build with the compiler, standard library, packages and DuckDB archives already installed. Filesystem caches remain warm.
- **Unchanged** immediately repeats the command with the same output path and unchanged source.
- **Edit** changes one output literal in `sales.main` and repeats the command. Every build must pass an ELF dependency check and print the expected text, including the edited literal. Execution and verification are outside the timer.

The total includes the [build wrapper](../scripts/with-duckdb.sh), compilation and linking. A temporary shim in `COMPILER_PATH` times the underlying `ld.lld` or `ld` process, including when Blood invokes the linker directly. The link median is part of the total. Other work such as setting up linker inputs and publishing the executable contributes to the total. The script requires one measured link per build and fails on unsupported linker configurations.

The `check` rows time `blood check examples/sales` separately, without the wrapper or a link. Compare medians on the same idle machine. Set `TMPDIR` to an executable directory on the filesystem where you normally build to include its I/O cost.

## Streaming BIGINT benchmark

From the repository root run `./bench/run.sh` on Linux x86-64 glibc. Install the project's normal static build dependencies and Python 3. The script uses the verified DuckDB 2.0.1 archives, compiles release binaries in a temporary directory and deletes them on exit. To reduce scheduling noise on Linux, run `taskset -c N ./bench/run.sh` with an allowed, idle logical CPU number in place of N.

Both clients open an in-memory database, set one engine thread and repeatedly run the same statement.

```sql
SELECT i FROM range(1000000) t(i)
```

Every pass checks 1,000,000 rows and the checksum 499,999,500,000, including warmups. Timing starts before parsing the SQL and ends after releasing the result. It includes statement execution, schema discovery, fetching all chunks and summing the values on the client. Database startup, thread configuration and printing are outside the timer.

- [Direct C](native.c) calls the DuckDB v2 API. It checks the schema and vector size, handles selections and validity, and accumulates into a 128-bit subtotal per chunk.
- [Blood](main.blood) uses the public cursor API. Blood drives the fetch loop and calls `Cursor.sum_i64` once per chunk. This method invokes the driver's [C vector kernel](../pkg/duckdb/src/columns.c). Neither path allocates an owned result row for every value.

The runner launches C, Blood, Blood, C sequentially. Each process discards five warmups and records 25 scans with a monotonic clock. It reports the median, nearest-rank p95 and median throughput from the resulting 50 samples per implementation. A ratio of 1.05 means Blood's median elapsed time was 5% longer for this run.

This is a narrow end-to-end comparison of a generated, non-null numeric column. It does not isolate FFI overhead or predict performance for file I/O, Arrow conversion, prepared statements, inserts or owned rows. Repeat on an idle machine before drawing conclusions about small differences.

## Peak memory during a long scan

Run [streaming.py](streaming.py) with `./bench/streaming.py` on Linux after `blood pkg fetch`. The runner builds one static executable and launches a fresh process for each sample. It alternates the engine default and `SET max_streaming_buffer_size = '256KB'` in default, tuned, tuned, default order twice. Each process opens its own in-memory database with one thread, a 32MB buffer manager limit and external access disabled. It scans 100,000,000 BIGINTs and verifies the row count and sum of 4,999,999,950,000,000.

Scan time includes execution, fetching, summing and closing the cursor. Peak resident memory comes from Linux `wait4` for the entire process, including startup, mapped code, DuckDB and allocator overhead. There are no warmups. A fresh process prevents a previous scan's peak from contaminating the next reading. Linux can include memory inherited before the executable starts, so the runner rejects peaks at or below the Python launcher's own high-water mark. Run it directly from a shell. Expect peak memory to exceed the buffer manager limit. A queue target does not set a hard bound on resident memory. Try both settings on your own workload before tuning a connection.

## Application workloads

Run [workloads.sh](workloads.sh) with `./bench/workloads.sh` from the repository root after `blood pkg fetch`. The script builds the [Blood benchmark](workloads.blood) with static linking and release optimization. The eleven paths (`prepare`, `reuse`, `group1`, `group64`, `columns`, `mixed`, `append`, `cursor`, `arrow`, `views`, `rows`) share one in-memory connection with a single DuckDB thread. Each path has three checked warmups and 24 measured samples. The order rotates within each workload with multiple paths. Setup and reporting happen outside the timers.

| Workload | Work per timed sample | Verification |
| --- | --- | --- |
| Lookups | 64 single-row queries on the same sequence of keys in an 8,192-row table with a primary key. Compare preparing on every call with reusing one statement. | Each price is checked against a formula inside the loop. |
| Writes | 256 two-column rows in one `Connection.tx`, including commit. Compare 256 single-row calls with four 64-row calls through `Statement.exec_many`. Both reuse a prepared statement and prebuilt parameter sets. A third path inserts two prebuilt slices and includes construction, binding and release of a fresh `ColumnBatch` in the timer. | After timing, check the change count, table count and exact contents using `EXCEPT ALL`, then empty the table. |
| Mixed Arrow writes | 8,192 prebuilt rows of BIGINT, nullable UTF-8, nullable BLOB with embedded NULs, DECIMAL(20,3) and DATE. Include the entire transaction and commit. | Verify the count and compare all output to the original table using `EXCEPT ALL`. |
| Arrow writes | One prebuilt 1,000,000-row slice starting at offset 7 with BIGINT, INTEGER, nullable DOUBLE and nullable BOOLEAN. Include staging and autocommit. | Verify the row count and every value, null and distinct key, then clear the table outside the timer. |
| Reads | 100,000 rows with two BIGINT columns, one nullable. Run the same query using cursor vector sums, owned Arrow batches, borrowed Arrow views or fully materialized rows. Both Arrow paths fetch at most 16,384 rows at a time and sum in Blood. Include reading, summing and releasing the result. | Check the row count and both sums against 4,999,950,000 and 12,000,080,000. |

The p50 and nearest-rank p95 are elapsed milliseconds per complete sample. Throughput divides rows per sample by median elapsed time. A lookup returns one row. The four read paths provide different ownership guarantees, so their times include different copying and allocation costs. Compare repeats on the same idle host. In-memory inserts exclude persistent storage costs.
