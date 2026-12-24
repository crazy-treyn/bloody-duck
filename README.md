<img src="assets/icon.svg" width="64" height="64" alt="">

# duckdb-blood

Embed DuckDB 2.0.1 in a Blood 0.0.22 application and ship one Linux executable. The native client runs in process. Add the SQL and Arrow adapters independently when you need them.

**0.1.0 release candidate** · Linux x86-64 with glibc · [MIT license](LICENSE)

DuckDB's v2 C API is still unstable. The client pins the headers and libraries together and checks the engine version at startup.

| Package | Use it for |
| --- | --- |
| [duckdb](research/developer-experience.md) | Prepared statements, transactions, exact values, native chunk scans, columnar writes and cancellation |
| [duckdb.sql](pkg/sql-duckdb/README.md) | Blood SQL literals, derived rows and transaction scopes |
| [duckdb.arrow](pkg/arrow/README.md) | Reading owned Arrow record batches and appending batches to tables |

## First query

```blood
test "total sales" {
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

## Build the example

Use a [Blood 0.0.22](https://github.com/anomalyco/blood/tree/v0.0.22) installation for Linux x86-64 (Haswell or Zen class and newer), Clang 16+, a static glibc and libstdc++ toolchain, Bash, Git, curl, tar, gzip, coreutils, util-linux `flock`, binutils and Python 3.9+. The [release checks](RELEASING.md) have additional test dependencies.

```sh
blood pkg fetch
mkdir -p build
./scripts/with-duckdb.sh blood build sales.main --release -o build/sales
./build/sales
./scripts/test.sh
```

The [sales example](examples/sales/main.blood) prints `Revenue: 750 cents`. The wrapper downloads the [official DuckDB archives](https://github.com/duckdb/duckdb/releases/tag/v2.0.1) once and verifies pinned SHA-256 digests before extracting them. It reuses the verified library cache under `${XDG_CACHE_HOME:-$HOME/.cache}/duckdb-blood`. The wrapper sets compiler and library paths only for the wrapped command. A system DuckDB installation is unnecessary.

## Use it in your project

1. Put [pkg/duckdb](pkg/duckdb) in your Blood workspace and list it in `workspace.blood`. The [example manifest](examples/sales/package.blood) uses `Dep { name: "duckdb", allow_ffi: true }`.
2. For an external Git dependency, use a commit containing the release sources. The [consumer manifest template](tests/consumer/package.blood.in) shows the subpaths and capability grants for all three packages. Replace `@URL@` and `@REV@` with the repository URL and full commit ID, remove unwanted adapters and their dependencies, then run `blood pkg lock` and `blood pkg fetch`.
3. Keep the [build wrapper](scripts/with-duckdb.sh), [static compiler helper](scripts/static-clang) and [shared compiler helper](scripts/shared-clang) together. Invoke the wrapper by path from your application directory, such as `/path/to/duckdb-blood/scripts/with-duckdb.sh blood build app.main --release -o app`.

The native package has no dependencies on Blood SQL or Arrow. The [external application](tests/consumer/main.blood) uses all three packages with a Parquet round trip. See the [native guide](research/developer-experience.md) for configuration, exact type mappings, lifetimes, transactions and bulk inserts.

## Deployment and iteration

**Static is the default.** Call `duckdb.enable_json()?` or `duckdb.enable_parquet()?` before opening the first database to use those extensions. Core functions, including `sum`, are always registered. By default the client disables automatic extension installation. DuckDB can still access files, even for an in-memory database. Keep SQL trusted, use bound parameters and consider `external_access: false`.

**Shared linking is optional.** It shortens the edit loop and lets several applications share the same library. For the shortest edit loop, run the app through the wrapper.

```sh
blood check examples/sales
DUCKDB_LINK=shared ./scripts/with-duckdb.sh blood run --dev sales.main
```

For a standalone shared build, make the matching `libduckdb.so` available on the loader path. This example places it beside the executable and sets `LD_LIBRARY_PATH` at launch.

```sh
mkdir -p build
DUCKDB_LINK=shared ./scripts/with-duckdb.sh bash -ec '
    blood build sales.main --dev -o build/sales-dev
    cp "$DUCKDB_SHARED_LIBRARY" build/libduckdb.so
'
LD_LIBRARY_PATH="$PWD/build" ./build/sales-dev
```

| Sales application, release build | Executable | Gzip transfer | Separate DuckDB library |
| --- | ---: | ---: | ---: |
| Static core | 54.2 MiB | 19.3 MiB | None |
| Static with JSON | 55.0 MiB | 19.6 MiB | None |
| Static with Parquet | 56.8 MiB | 20.3 MiB | None |
| Static with both | 57.5 MiB | 20.6 MiB | None |
| Shared core | 172 KiB | 84 KiB | 92.1 MiB |

Measured with Blood 0.0.22 and Clang 23.1.5 on Linux x86-64. Results vary with the application and toolchain. The [size check](scripts/measure-size.sh) runs every variant, checks output and inspects ELF dependencies. A static glibc executable may still depend on the host for services such as account or name lookup. The release test runs a static Parquet, SQL and Arrow consumer in a filesystem with no installed libraries, extension cache or network when Bubblewrap is available.

Use `blood check` for quick feedback without linking. The normal application build links a cached DuckDB archive. It never recompiles DuckDB's C++ sources. Reproduce clean builds, small edits and the link portion separately with `./bench/compile.py --samples 5`.

## Performance and scope

Start with `each_chunk` or `scan` for large results, `column_batch` for bulk inserts and prepared statements for repeated lookups. The [benchmark suite](bench/README.md) checks a direct C baseline, typed and nullable reads, bulk inserts, Arrow batches and compile times. The regular `query` API and Blood SQL adapter materialize owned rows. For memory-sensitive scans, [tune the result queue](research/developer-experience.md#scan-by-chunk) and [measure peak memory](bench/README.md#peak-memory-during-a-long-scan).

DuckDB 2.0.1 has no transaction savepoints. The Arrow adapter supports owned flat batches and copies buffers. Native reads include nested types. See the [architecture](research/architecture.md) for deliberate limits, including extension callbacks and platform coverage.

Client code is [MIT licensed](LICENSE). Vendored headers retain [DuckDB's MIT notice](pkg/duckdb/src/duckdb/LICENSE). The source archive contains no prebuilt engine. Check the notices for all linked components when distributing an application.
