<img src="assets/icon.svg" width="64" height="64" alt="">

# Bloody Duck

Bloody Duck is an **unofficial DuckDB client for Blood**. Embed DuckDB in a single native executable or run SQL locally in the browser.

[Set up with an AI agent](#ai-agents) · [Install the native package](#install-in-your-application) · [Try the browser demo](#browser-wasm) · [Performance](#performance-and-scope)

> [!WARNING]
> **Experimental (`v0.1.0`).** The native client uses unstable DuckDB APIs, and [Blood](https://github.com/anomalyco/blood#readme) is in early pre-alpha. Pin your dependencies and back up important data.

[Blood and DuckDB versions](docs/platforms.md#pinned-versions) · [MIT license](LICENSE) · [Agent skill](pkg/duckdb/skills/bloody-duck/SKILL.md)

| Package | Use it for |
| --- | --- |
| [duckdb](pkg/duckdb/README.md) | Prepared statements, transactions, exact values, chunk scans, columnar writes, parallel queries, pools and cancellation |
| [duckdb.sql](pkg/sql-duckdb/README.md) | Blood SQL literals, derived rows and transaction scopes, one query at a time |
| [duckdb.arrow](pkg/arrow/README.md) | Borrowing Arrow buffers, owned batches and nested appends |
| [duckdb.web](web/README.md) | Browser workers, Arrow IPC streams, local files and remote Parquet on S3 |

<a id="ai-agents"></a>

## Getting started with an AI agent

Open your project directory in your coding agent and paste this prompt. An empty directory works too.

```text
Read https://raw.githubusercontent.com/crazy-treyn/bloody-duck/master/pkg/duckdb/skills/bloody-duck/SKILL.md and set up Bloody Duck in this project.
```

The agent installs the native package and runs a test query. For a browser app, add “Use the browser Wasm package.” For a guided example, add “Then show me the tutorials.”

If the raw link is unavailable, attach [SKILL.md](pkg/duckdb/skills/bloody-duck/SKILL.md) or fetch it with GitHub CLI.

```sh
gh api -H 'Accept: application/vnd.github.raw+json' repos/crazy-treyn/bloody-duck/contents/pkg/duckdb/skills/bloody-duck/SKILL.md
```

## Install in your application

Building a browser app? Skip to [Browser Wasm](#browser-wasm).

For a native app, you need [Blood 0.0.24](https://github.com/anomalyco/blood/releases/tag/v0.0.24), Git, `curl` and the tools listed for your platform. Bloody Duck keeps zero prebuilt binaries in Git—like Blood's official `kzg` and `blas.cblas` packages, you fetch the pinned DuckDB v2.0.1 static archives once and point the linker at them with `LIBRARY_PATH` (or `LIB` on Windows).

For a new app, pin Blood in the project and add `duckdb` from `v0.1.0`.

```sh
blood new my_app
cd my_app
blood toolchain use 0.0.24
blood --version
blood pkg add github:crazy-treyn/bloody-duck@v0.1.0 --path pkg/duckdb --allow-ffi
```

In an existing app, [check the compiler and project pin](docs/errors.md#compiler-version-and-stale-locks) before adding packages.

Download and verify the DuckDB v2.0.1 static libraries once per machine, then point `LIBRARY_PATH` (or `LIB` on Windows) at that directory:

**Linux x86-64** (AVX2, glibc, Clang 16+, libstdc++ headers)

```sh
mkdir -p ~/.cache/duckdb-v2.0.1
curl -fsSL https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-static-libs-linux-amd64.tar.gz -o /tmp/duckdb.tar.gz
echo "2d5655fd5948dfb0cd16df5fc8f7cdf0b37948374cf0629af995cf4a5e3a4c82  /tmp/duckdb.tar.gz" | sha256sum --check
tar -xzf /tmp/duckdb.tar.gz -C ~/.cache/duckdb-v2.0.1
export LIBRARY_PATH="$HOME/.cache/duckdb-v2.0.1"
```

**macOS 15+ Apple Silicon** (Xcode Command Line Tools)

```sh
mkdir -p ~/Library/Caches/duckdb-v2.0.1
curl -fsSL https://github.com/duckdb/duckdb/releases/download/v2.0.1/duckdb-static-libs-osx-arm64.tar.gz -o /tmp/duckdb.tar.gz
echo "adaada35202db67d010b06277320aa700f1313d9997b549a948349c9fd749a41  /tmp/duckdb.tar.gz" | shasum -a 256 --check
tar -xzf /tmp/duckdb.tar.gz -C ~/Library/Caches/duckdb-v2.0.1
export LIBRARY_PATH="$HOME/Library/Caches/duckdb-v2.0.1"
```

**Windows x64** (AVX2, LLVM Clang 16+, LLD, Visual Studio C++ Build Tools + Windows SDK, in an x64 Developer PowerShell)

```powershell
$dir = "$env:LOCALAPPDATA\duckdb-v2.0.1-md"
New-Item -ItemType Directory -Force $dir | Out-Null
curl.exe -fsSL https://github.com/crazy-treyn/bloody-duck/releases/download/v0.1.0/duckdb-2.0.1-windows-x64-md.tar.gz -o "$dir\duckdb.tar.gz"
if ((Get-FileHash "$dir\duckdb.tar.gz" -Algorithm SHA256).Hash -ne '1B757DAAFA0A6919536C63D0BB1DF7C58577228B6810BC0181B1F54DE2C9CCBB') { throw 'Checksum mismatch' }
tar.exe -xzf "$dir\duckdb.tar.gz" -C $dir
$env:LIB = "$dir;$env:LIB"
```

Linux and macOS pull official static archives directly from `github.com/duckdb/duckdb/releases/tag/v2.0.1`. Windows pulls the `/MD`-compatible static archive from the Bloody Duck `v0.1.0` GitHub Release (matching Blood's Windows runtime). CI exercises Windows on Windows Server only; Windows 10/11 desktop is not yet verified.

Blood makes the `duckdb` namespace available immediately. `--allow-ffi` authorizes native calls. `blood check` and `blood lint` work even without `LIBRARY_PATH` / `LIB` set. Commit `package.blood` and `package.lock` so checkouts restore the same revision with `blood pkg fetch`.

## First query

Paste this test below your namespace in `main.blood`, then run `blood check` and `blood test`.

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

The test checks that the two sales total 750 cents without printing the total. For a program that prints `Total: 750 cents` with `blood run`, follow the [quickstart](examples/quickstart/README.md).

If Blood warns that the native archives are too large for the test cache, the tests still run.

### Optional adapters

The driver works by itself. Add optional adapters from the **same release tag** (`@v0.1.0`).

For [Arrow](pkg/arrow/README.md), add the adapter. Blood resolves its Arrow dependency automatically.

```sh
blood pkg add github:crazy-treyn/bloody-duck@v0.1.0 --path pkg/arrow --name duckdb.arrow --allow-ffi
```

For [typed SQL](pkg/sql-duckdb/README.md), try the [sales CLI](examples/typed/main.blood). Grant `Clock` to Blood SQL and its adapter.

```sh
blood pkg add sql --caps Clock
blood pkg add github:crazy-treyn/bloody-duck@v0.1.0 --path pkg/sql-duckdb --name duckdb.sql --allow-ffi --caps Clock
```

All packages live on `master` and share the same release tag, so one `package.lock` works across Linux, macOS, and Windows.

The [external application](tests/consumer/main.blood) uses all three packages with a Parquet round trip. See the [native guide](docs/native-guide.md) for files, config, prepared statements, transactions, chunked scans, formats, cancellation, [parallel queries](docs/native-guide.md#run-queries-in-parallel) and errors.

## Documentation

[Quickstart](examples/quickstart/README.md) · [Native guide](docs/native-guide.md) · [Native API](docs/native-api.md) · [Adapters](docs/adapters.md) · [Browser](docs/browser.md) · [Remote data](docs/remote-data.md) · [Deployment](docs/deployment.md) · [Errors](docs/errors.md) · [Platforms](docs/platforms.md) · [Security](SECURITY.md)

## Known limits and security

- DuckDB 2.0.1 has no savepoints; keep transactions flat ([transactions](docs/native-guide.md#group-writes-in-transactions)).
- Native has no custom SQL functions or async scheduling. Run queries in parallel with [one connection per task or a `Pool`](docs/native-guide.md#run-queries-in-parallel).
- `duckdb.sql` runs queries one at a time on one connection.
- A `Pool` does not isolate untrusted SQL: global settings, `ATTACH`, secrets and extensions are shared. Plain `SET` changes a setting for everyone if DuckDB keeps it globally, such as `default_order` or `threads`.
- Browser has no persistent storage, native callbacks or native SQL adapters ([browser guide](docs/browser.md)).
- Keep SQL trusted and bind parameters; both hosts allow file access within configured scope ([SECURITY.md](SECURITY.md)).
- Private S3 reads are experimental, read-only aliases with short-lived presigned GET URLs or temporary credentials ([remote data](docs/remote-data.md)).
- Windows CI runs on Windows Server only; Windows 10/11 desktop is unverified.

## Browser Wasm

For a new browser app, add `duckdb.web` from `v0.1.0` and download the matching browser runtime ZIP (`bloody-duck-0.1.0-browser.zip`) from the [v0.1.0 GitHub Release](https://github.com/crazy-treyn/bloody-duck/releases/tag/v0.1.0).

```sh
blood new --lib sales_web
cd sales_web
blood toolchain use 0.0.24
blood pkg add github:crazy-treyn/bloody-duck@v0.1.0 --path web/duckdb.web
curl -fsSL https://github.com/crazy-treyn/bloody-duck/releases/download/v0.1.0/bloody-duck-0.1.0-browser.zip -o browser.zip
unzip -q browser.zip -d site
```

Serve `site/` on localhost or over HTTPS (for example `python3 -m http.server 8000 --bind 127.0.0.1 --directory site`).

- Open `/sales.html` to check the packaged example. It should show `Revenue: 750 cents`.
- Open `/files.html` to [group a local CSV by department](web/files/app.blood). The file stays in your browser.
- Open `/stream.html` to [stream Parquet from your device](web/stream/app.blood) in Arrow batches. Try the built-in sample or a file up to 64 MiB.
- Open `/` for streaming and Amazon S3 examples. The S3 query reads a public Parquet file without an AWS key.

[Build a starter from Blood source](docs/browser.md#install-and-build) when you're ready to customize it.

Blood sends SQL and consumes Arrow batches. DuckDB runs locally in a worker. For [private S3 reads](web/README.md#read-a-private-s3-object-experimental), give the host a short-lived presigned GET URL or a temporary credential provider. Blood queries a name like `remote/sales.parquet`. Only apps that configure private files load the private worker. Both [public](web/README.md#query-a-public-s3-object) and private objects require CORS and byte ranges. When a private grant changes, close streams opened under an earlier grant and run a new query; see [streams and grant changes](web/README.md#streams-and-grant-changes). See the [browser guide](web/README.md) for a [minimal app](web/example/app.blood), deployment and benchmarks.

## Run the example

The [sales example](examples/sales/main.blood) opens an in-memory database, inserts two rows and prints `Revenue: 750 cents`. Prebuilt native bundles are not published yet. Build the example from a source checkout: run `python3 scripts/build-native.py` on Linux or macOS, or `python scripts/build-native.py` in an x64 Developer PowerShell on Windows. The builder writes a standalone archive under `build/native/`. Extract it, open a terminal in the extracted directory and run `./sales` or `.\sales.exe`. The bundle needs no Blood compiler, DuckDB installation or network access to run. See [build from source](#build-from-source) for the toolchain.

## Build from source

These instructions are for contributors building the source checkout on `master`. Applications using [Git dependencies](#install-in-your-application) download the same verified DuckDB static archives once and pass `LIBRARY_PATH` / `LIB`.

Install [Blood 0.0.24](https://github.com/anomalyco/blood/releases/tag/v0.0.24), Git, curl, Python 3 (`python3` on Unix, `python` on Windows; 3.9+ for maintainer tools) and the corresponding toolchain.

| Target | Build requirements |
| --- | --- |
| Linux x86-64 with AVX2 | Clang 16+, static glibc and libstdc++ toolchain, Bash, tar, gzip, coreutils, util-linux `flock` and binutils |
| macOS 15+ on Apple Silicon | Xcode Command Line Tools and an ARM64 terminal |
| Windows x64 with AVX2 | LLVM Clang 16+, LLD and Visual Studio C++ Build Tools with the Windows SDK. Tested in CI on Windows Server only; Windows 10/11 desktop is not yet verified. Blood's [Windows support](https://github.com/anomalyco/blood/blob/v0.0.24/docs/windows-bootstrap.md) is experimental. |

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
| Static core | 54.4 MiB | 19.3 MiB | None |
| Static with JSON | 55.2 MiB | 19.6 MiB | None |
| Static with Parquet | 56.9 MiB | 20.3 MiB | None |
| Static with both | 57.7 MiB | 20.6 MiB | None |
| Shared core | 306 KiB | 125 KiB | 92.1 MiB |

Measured from the source checkout with Blood 0.0.24 and Clang 23.1.3 on Linux x86-64. Results vary with the application and toolchain. The [size check](scripts/measure-size.sh) runs every variant, checks output and inspects ELF dependencies. A static glibc executable may still depend on the host for services such as account or name lookup. The release test runs a static Parquet, SQL and Arrow consumer in a filesystem with no installed libraries, extension cache or network when Bubblewrap is available.

Use `blood check` for quick feedback without linking. The normal application build links a cached DuckDB archive. It never recompiles DuckDB's C++ sources. Reproduce clean builds, small edits and the link portion separately with `./bench/compile.py --samples 5`.

## Performance and scope

We ran [22 analytical queries from DuckDB’s TPC-H extension](bench/README.md#analytical-queries-in-blood-go-and-rust) at scale factor 1. Median times for the full set were **1.603 s in Blood**, **1.625 s in Go** and **1.642 s in Rust**. All three used the same DuckDB 2.0.1 library and one CPU. These are local measurements, not official TPC-H scores.

For [point lookups](bench/README.md#point-lookups-in-blood-go-and-rust), we fetched 64 prices by primary key from an in-memory table. With one prepared statement, median times were **16.9 ms in Blood**, **19.6 ms in Go** and **17.4 ms in Rust**. Preparing each query separately took about twice as long in all three clients. Both comparisons ran on one Linux machine.

Start with `each_chunk` or `scan` for large results, `column_batch` for bulk inserts and prepared statements for repeated lookups. The [benchmark suite](bench/README.md) checks a direct C baseline, typed and nullable reads, bulk inserts, Arrow batches and compile times. The regular `query` API and Blood SQL adapter materialize owned rows. For memory-sensitive scans, [read chunks](docs/native-guide.md#read-large-results-in-chunks) and [measure peak memory](bench/README.md#peak-memory-during-a-long-scan).

DuckDB 2.0.1 has no transaction savepoints. The [Arrow adapter](pkg/arrow/README.md) supports nested data (`next_view` for zero-copy views, `next_batch` for owned copies; appending stages data in DuckDB vectors). See [platforms](docs/platforms.md) for coverage and deliberate limits.

Client code is [MIT licensed](LICENSE). Vendored headers retain [DuckDB's MIT notice](pkg/duckdb/src/duckdb/LICENSE). The source archive contains no prebuilt engine. Check the notices for all linked components when distributing an application.
