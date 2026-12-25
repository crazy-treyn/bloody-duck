<img src="assets/icon.svg" width="64" height="64" alt="">

# duckdb-blood

> [!WARNING]
> **duckdb-blood is experimental, pre-1.0 and unreleased.** Version 0.1.0 has no release tag, GitHub Release or published native bundle. [Blood](https://github.com/anomalyco/blood#readme) is in early pre-alpha. The native client targets DuckDB’s [v2 C API](pkg/duckdb/src/duckdb/duckdb_v2.h) and opts into its unstable functions with `DUCKDB_V2_API_ALLOW_UNSTABLE`. The browser client uses DuckDB-Wasm 2.0.1 in `@duckdb/duckdb-wasm` 1.33.1-dev136.0. These interfaces can change without backward compatibility. Pin your dependencies and keep backups of important data.

Embed DuckDB in a Blood application. Ship a single native executable or [run SQL in the browser](#browser-wasm) with Blood, DuckDB-Wasm and Arrow.

**0.1.0 experimental (unreleased)** · Blood 0.0.22 · DuckDB 2.0.1 · Linux x86-64 · Apple Silicon macOS · Windows x64 · Browser Wasm · [MIT license](LICENSE) · [Agent skill](pkg/duckdb/skills/duckdb-blood/SKILL.md)

| Package | Use it for |
| --- | --- |
| [duckdb](pkg/duckdb/README.md) | Prepared statements, transactions, exact values, native chunk scans, columnar writes and cancellation |
| [duckdb.sql](pkg/sql-duckdb/README.md) | Blood SQL literals, derived rows and transaction scopes |
| [duckdb.arrow](pkg/arrow/README.md) | Borrowing Arrow buffers, reading owned batches and appending nested data |
| [duckdb.web](web/README.md) | Browser workers, Arrow IPC streams, local files and public or experimental private remote Parquet on S3 |

## Install in your application

For [browser applications](#browser-wasm), use `duckdb.web`. For native applications, start in a [Blood 0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22) project with Git access to this repository and the usual native compiler for your platform. For a new project, run `blood new my_app` and `cd my_app`. **Run one command for your target.** The package includes the compiled DuckDB engine. No installer, Python, environment setup or separate DuckDB download is needed.

**Linux x86-64** with AVX2, glibc, Clang and the libstdc++ development files

```sh
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/linux-x64 --path duckdb --allow-ffi
```

**macOS 15+ on Apple Silicon** with the Xcode Command Line Tools

```sh
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/macos-arm64 --path duckdb --allow-ffi
```

**Windows x64** with AVX2, LLVM and the Windows SDK, in an x64 Developer PowerShell

```powershell
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/windows-x64 --path duckdb --allow-ffi
```

CI exercises Windows on Windows Server only. Windows 10/11 desktop is not yet verified.

Blood makes the `duckdb` namespace available immediately. The `--allow-ffi` flag authorizes the native calls. Commit `package.blood` and `package.lock` so new checkouts can restore the same revision with `blood pkg fetch`. Each lock selects one platform. See [using multiple targets](#using-multiple-targets) for cross-platform projects.

## First query

Paste this test below your namespace in `main.blood`, then run `blood test`.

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

Use `blood run` and `blood build --release` as usual. They run or build your application's `main`. The test above leaves a new project's greeting unchanged. See the [sales program](examples/sales/main.blood) for a complete executable. Blood 0.0.22 may report that its test verdict cache is disabled because a native archive exceeds 16 MiB. This means the tests run again. No environment changes are needed.

### Quick check

For a two-minute smoke test on Linux, macOS and Windows, use the [quickstart starter project](examples/quickstart/README.md). Its README has the commands to build and run the program.

### Optional adapters

The driver works by itself. Use the **same package branch** as the driver for each adapter. These examples use Linux. Substitute `pkg/macos-arm64` or `pkg/windows-x64` as needed.

For [Arrow](pkg/arrow/README.md), add the adapter. Blood resolves its Arrow dependency automatically.

```sh
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/linux-x64 --path duckdb.arrow --allow-ffi
```

For [typed SQL](pkg/sql-duckdb/README.md), grant `Clock` to Blood SQL and its adapter.

```sh
blood pkg add sql --caps Clock
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/linux-x64 --path duckdb.sql --allow-ffi --caps Clock
```

**Adding an adapter later** requires the same Git commit as the driver. If the branch has advanced, `blood pkg update` refreshes all branch dependencies together. Review the resulting lockfile before adding the adapter. To keep the installed version, get `source.commit` from `blood pkg info duckdb --json`. Use that same full SHA in `rev: "…"` in place of each DuckDB `branch` in `package.blood`, run `blood pkg lock`, and replace `--branch pkg/linux-x64` with `--rev <SHA>` in the commands above.

The [external application](tests/consumer/main.blood) uses all three packages with a Parquet round trip. See the [native guide](research/developer-experience.md) for configuration, exact types, ownership, transactions and bulk inserts.

### Using multiple targets

Each branch packages one architecture so a Linux build only fetches Linux libraries. When switching targets, change the branch on all DuckDB dependencies together, run `blood pkg lock`, and review the resulting lockfile. Keep separate manifest and lock pairs for concurrent builds across targets. Blood 0.0.22 has no target selector for Git dependencies.

To migrate from the old launcher, change each DuckDB dependency's Git `rev` to `branch: "pkg/linux-x64"` (or your platform branch) and its `path` to the package name, such as `"duckdb.arrow"`. Preserve the FFI and Clock grants, run `blood pkg lock` and `blood test`, then remove the old launcher from your application.

## Known limits and security

- DuckDB 2.0.1 has no transaction savepoints. Keep managed transactions flat. See [atomic writes and scoped reads](research/developer-experience.md#atomic-writes-and-scoped-reads).
- The native driver has no custom SQL functions, connection pooling or asynchronous scheduling. Use one connection per concurrent worker. See [architecture](research/architecture.md#reads-and-writes).
- The browser package has no persistent storage, native callbacks or native SQL adapters. See [API and ownership](web/README.md#api-and-ownership).
- SQL passed to either engine must be trusted. Bind application data with parameters; both hosts still allow file access within their configured scope. See [deployment and iteration](#deployment-and-iteration) and [deploy](web/README.md#deploy).
- Private S3 reads are experimental. They use read-only aliases with short-lived presigned GET URLs or temporary credentials. See [read a private S3 object](web/README.md#read-a-private-s3-object-experimental).
- Windows is exercised in CI on Windows Server only; Windows 10/11 desktop is not yet verified. See [build from source](#build-from-source).
- Version 0.1.0 is unreleased and prebuilt native bundles are not published. See [run the example](#run-the-example).

## Browser Wasm

```sh
blood pkg add github:crazy-treyn/duckdb-blood --branch pkg/wasm32 --path duckdb.web
```

The package includes DuckDB 2.0.1, both workers, a JavaScript host, signed JSON and Parquet extensions, and a working Blood demo. Run `blood pkg info duckdb.web --json` and serve the `browser/` folder under `cache_path` from a static web host. Try **Local sales**, **Stream 1M rows** or **Amazon S3**. Only the last example fetches remote data. It reads a public Parquet file without an AWS key.

Blood sends SQL and consumes Arrow batches. DuckDB runs locally in a worker. For [private S3 reads](web/README.md#read-a-private-s3-object-experimental), give the host a short-lived presigned GET URL or a temporary credential provider. Blood queries a name like `remote/sales.parquet`. Only apps that configure private files load the private worker. Both [public](web/README.md#query-a-public-s3-object) and private objects require CORS and byte ranges. When a private grant changes, close streams opened under an earlier grant and run a new query; see [streams and grant changes](web/README.md#streams-and-grant-changes). See the [browser guide](web/README.md) for a [minimal app](web/example/app.blood), deployment and benchmarks.

## AI agents

Point an agent at the [DuckDB for Blood skill](pkg/duckdb/skills/duckdb-blood/SKILL.md) or install the containing `duckdb-blood` directory in a skill manager. In Codex, invoke it with `$duckdb-blood`. For the exact version in your app, run `blood pkg info duckdb --json` and open `skills/duckdb-blood/SKILL.md` under the reported `cache_path`. The package leaves your agent configuration untouched.

## Run the example

The [sales example](examples/sales/main.blood) opens an in-memory database, inserts two rows and prints `Revenue: 750 cents`. Prebuilt native bundles are not published yet. Build the example from a source checkout: run `python3 scripts/build-native.py` on Linux or macOS, or `python scripts/build-native.py` in an x64 Developer PowerShell on Windows. The builder writes a standalone bundle under `build/native/`. Open a terminal in the extracted directory and run `./sales` or `.\sales.exe`. The bundle needs no Blood compiler, DuckDB installation or network access to run. See [build from source](#build-from-source) for the toolchain.

## Build from source

These instructions are for contributors building the source checkout on `master`. Applications using the [platform packages](#install-in-your-application) already have all the DuckDB libraries they need.

Install [Blood 0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22), Git, curl and the corresponding toolchain.

| Target | Build requirements |
| --- | --- |
| Linux x86-64 with AVX2 | Clang 16+, static glibc and libstdc++ toolchain, Bash, tar, gzip, coreutils, util-linux `flock` and binutils |
| macOS 15+ on Apple Silicon | Xcode Command Line Tools and an ARM64 terminal |
| Windows x64 with AVX2 | LLVM Clang 16+, LLD and Visual Studio C++ Build Tools with the Windows SDK. Tested in CI on Windows Server only; Windows 10/11 desktop is not yet verified. Blood's [Windows support](https://github.com/anomalyco/blood/blob/v0.0.22/docs/windows-bootstrap.md) is experimental. |

### Linux and macOS

```sh
blood pkg fetch
mkdir -p build
./scripts/with-duckdb.sh blood build sales.main --release -o build/sales
./build/sales
./scripts/with-duckdb.sh blood test --release
```

### Windows

Run these commands in an x64 Developer PowerShell with `clang.exe` and `lld-link.exe` on `PATH`.

```powershell
blood pkg fetch
New-Item -ItemType Directory -Force build | Out-Null
.\scripts\with-duckdb.ps1 blood build sales.main --release -o build/sales.exe
.\build\sales.exe
.\scripts\with-duckdb.ps1 blood test --release
```

The wrappers download the [official DuckDB archives](https://github.com/duckdb/duckdb/releases/tag/v2.0.1) and check pinned SHA-256 digests. The cache lives under `duckdb-blood` in `~/.cache` on Linux, `~/Library/Caches` on macOS and `%LOCALAPPDATA%` on Windows. Unix builds respect `XDG_CACHE_HOME`. The Windows wrapper also builds a small Clang adapter to match DuckDB's static runtime. The wrappers set paths only for the wrapped command.

## Deployment and iteration

**The native package embeds DuckDB in the executable.** Ship your app without a DuckDB DLL, shared library, server or package cache. Ordinary Blood builds still use the platform's system runtimes, including libstdc++ on Linux and the Microsoft Visual C++ runtime on Windows. The [source checkout](#build-from-source) also supports a fully static glibc build on Linux and a static Microsoft runtime build on Windows. Include the [client license](LICENSE), [DuckDB license](pkg/duckdb/src/duckdb/LICENSE) and [third-party notices](pkg/duckdb/DuckDB-THIRD-PARTY-NOTICES.txt) when distributing your application.

Call `duckdb.enable_json()?` or `duckdb.enable_parquet()?` before opening the first database to use those extensions. Core functions, including `sum`, are always registered. By default the client disables automatic extension installation. DuckDB can still access files, even for an in-memory database. Keep SQL trusted, use bound parameters and consider `external_access: false`.

**Shared linking is available from the Linux source checkout.** It shortens the edit loop and lets several applications share the same library. For the shortest edit loop, run the app through the wrapper.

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

Measured from the source checkout with Blood 0.0.22 and Clang 23.1.5 on Linux x86-64. Results vary with the application and toolchain. The [size check](scripts/measure-size.sh) runs every variant, checks output and inspects ELF dependencies. A static glibc executable may still depend on the host for services such as account or name lookup. The release test runs a static Parquet, SQL and Arrow consumer in a filesystem with no installed libraries, extension cache or network when Bubblewrap is available.

Use `blood check` for quick feedback without linking. The normal application build links a cached DuckDB archive. It never recompiles DuckDB's C++ sources. Reproduce clean builds, small edits and the link portion separately with `./bench/compile.py --samples 5`.

## Performance and scope

Start with `each_chunk` or `scan` for large results, `column_batch` for bulk inserts and prepared statements for repeated lookups. The [benchmark suite](bench/README.md) checks a direct C baseline, typed and nullable reads, bulk inserts, Arrow batches and compile times. The regular `query` API and Blood SQL adapter materialize owned rows. For memory-sensitive scans, [tune the result queue](research/developer-experience.md#scan-by-chunk) and [measure peak memory](bench/README.md#peak-memory-during-a-long-scan).

DuckDB 2.0.1 has no transaction savepoints. The [Arrow adapter](pkg/arrow/README.md) supports nested data. Use `next_view` for zero-copy access to DuckDB’s exported buffers or `next_batch` to keep an owned copy. Appending stages data in DuckDB vectors. See the [architecture](research/architecture.md) for deliberate limits, including extension callbacks and platform coverage.

Client code is [MIT licensed](LICENSE). Vendored headers retain [DuckDB's MIT notice](pkg/duckdb/src/duckdb/LICENSE). The source archive contains no prebuilt engine. Check the notices for all linked components when distributing an application.
