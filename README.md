<img src="assets/icon.svg" width="64" height="64" alt="">

# duckdb-blood

> [!WARNING]
> **duckdb-blood is experimental.** [Blood](https://github.com/anomalyco/blood#readme) is in early pre-alpha. This client targets DuckDB’s [v2 C API](pkg/duckdb/src/duckdb/duckdb_v2.h) and opts into its unstable functions with `DUCKDB_V2_API_ALLOW_UNSTABLE`. Both interfaces can change without backward compatibility. Pin your dependencies and keep backups of important data.

Embed DuckDB in a Blood application and ship one executable. Pick the native client alone or add SQL and Apache Arrow independently.

**0.1.0 experimental** · Blood 0.0.22 · DuckDB 2.0.1 · Linux x86-64 · Apple Silicon macOS · Windows x64 · [MIT license](LICENSE) · [Agent skill](pkg/duckdb/skills/duckdb-blood/SKILL.md)

| Package | Use it for |
| --- | --- |
| [duckdb](research/developer-experience.md) | Prepared statements, transactions, exact values, native chunk scans, columnar writes and cancellation |
| [duckdb.sql](pkg/sql-duckdb/README.md) | Blood SQL literals, derived rows and transaction scopes |
| [duckdb.arrow](pkg/arrow/README.md) | Borrowing Arrow buffers, reading owned batches and appending nested data |

## Install in your application

Install [Blood 0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22) and the [native build tools](#build-from-source). Start with an existing package or run `blood new my_app` and `cd my_app`. Save [duckdb-blood.py](duckdb-blood.py) beside your `package.blood`. You need Git access to this repository over HTTPS. On Windows use `python` in an x64 Developer PowerShell.

```sh
python3 duckdb-blood.py add
```

Paste the [first query](#first-query) below your namespace in `main.blood`. The `test` command runs the query. The `run` and `build` commands use your application’s `main`, which still prints a greeting in a new project. For a complete program, see the [sales example](examples/sales/main.blood).

```sh
python3 duckdb-blood.py test
python3 duckdb-blood.py run
python3 duckdb-blood.py build --release
```

The launcher uses Blood’s package manager to pin the current `master` commit on first install and grant FFI to the driver. Use `add --rev <40-character-commit>` to choose the initial pin. Repeating `add` keeps it. Commit `duckdb-blood.py`, `package.blood` and `package.lock`. On a fresh checkout, `run`, `test` and `build` restore the locked packages and verify their contents before using the packaged build tools. The first native build downloads and checks the matching DuckDB archives. Later builds reuse them.

- `python3 duckdb-blood.py add --arrow` adds Blood Arrow and the Arrow adapter.
- `python3 duckdb-blood.py add --sql` adds Blood SQL and its adapter with the `Clock` capability. Combine both flags to install all three packages.
- `python3 duckdb-blood.py exec bash` opens a project shell for ordinary `blood run`, `blood test` and `blood build` commands. Use `exec pwsh` on Windows. Exit the shell to restore your usual environment.

To upgrade an existing pin, set the same full `rev` on the driver and every installed adapter in the workspace’s package manifests. Run `blood pkg lock`, then `python3 duckdb-blood.py add` to verify the new tools. Review the changes to the lockfile before committing.

## AI agents

Point an agent at the [DuckDB for Blood skill](pkg/duckdb/skills/duckdb-blood/SKILL.md) for package setup, linear handles, query selection, Arrow ownership and runnable tests. The driver ships the skill with each revision. From an installed app, these commands read the version pinned in your lockfile.

```sh
python3 duckdb-blood.py skill
python3 duckdb-blood.py skill --path
```

The first command prints the instructions. The second prints the file path to share with an agent. For a skill manager, install the containing `duckdb-blood` directory. In Codex, invoke it with `$duckdb-blood`. Installing the client leaves your agent configuration untouched.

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

## Run the example

The [sales example](examples/sales/main.blood) opens an in-memory database, inserts two rows and prints `Revenue: 750 cents`. To try a prebuilt example, extract the matching [native build artifact](RELEASING.md#native-binary-bundles), open a terminal in the extracted directory and run `./sales` or `.\sales.exe`. No Blood compiler, DuckDB installation or network access is needed to run it.

## Build from source

The following commands build the sales example from a checkout of this repository. The same prerequisites apply to applications using the launcher.

Install [Blood 0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22), Git, curl and Python 3.9+ on the target machine. Use a native shell and the corresponding toolchain.

| Target | Build requirements |
| --- | --- |
| Linux x86-64 with AVX2 | Clang 16+, static glibc and libstdc++ toolchain, Bash, tar, gzip, coreutils, util-linux `flock` and binutils |
| macOS 15+ on Apple Silicon | Xcode Command Line Tools and an ARM64 terminal |
| Windows 10/11 x64 with AVX2 | LLVM Clang 16+, LLD and Visual Studio C++ Build Tools with the Windows SDK. Blood's [Windows support](https://github.com/anomalyco/blood/blob/v0.0.22/docs/windows-bootstrap.md) is experimental. |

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
python scripts/with-duckdb.py blood build sales.main --release -o build/sales.exe
.\build\sales.exe
python scripts/with-duckdb.py blood test --release
```

The wrappers download the [official DuckDB archives](https://github.com/duckdb/duckdb/releases/tag/v2.0.1) and check pinned SHA-256 digests. The cache lives under `duckdb-blood` in `~/.cache` on Linux, `~/Library/Caches` on macOS and `%LOCALAPPDATA%` on Windows. Unix builds respect `XDG_CACHE_HOME`. The Windows wrapper also builds a small Clang adapter to match DuckDB's static runtime. The wrappers set paths only for the wrapped command.

## Manual integration

The native package has no dependency on Blood SQL or Arrow. Its [build tools](pkg/duckdb/tools) ship inside the package. For a local workspace, list `pkg/duckdb` in `workspace.blood` and use the [example manifest](examples/sales/package.blood). For a Git dependency see the [consumer manifest](tests/consumer/package.blood.in). Supply the URL and full commit, keep the selected packages and their grants, then run `blood pkg lock` and `blood pkg fetch`. Use the matching checkout’s `scripts/with-duckdb.sh` or `scripts/with-duckdb.py` from your application directory.

The [external application](tests/consumer/main.blood) uses all three packages with a Parquet round trip. See the [native guide](research/developer-experience.md) for configuration, exact type mappings, lifetimes, transactions and bulk inserts.

## Deployment and iteration

**Static is the default.** Call `duckdb.enable_json()?` or `duckdb.enable_parquet()?` before opening the first database to use those extensions. Core functions, including `sum`, are always registered. By default the client disables automatic extension installation. DuckDB can still access files, even for an in-memory database. Keep SQL trusted, use bound parameters and consider `external_access: false`.

**Shared linking is available on Linux.** It shortens the edit loop and lets several applications share the same library. For the shortest edit loop, run the app through the wrapper.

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

DuckDB 2.0.1 has no transaction savepoints. The [Arrow adapter](pkg/arrow/README.md) supports nested data. Use `next_view` for zero-copy access to DuckDB’s exported buffers or `next_batch` to keep an owned copy. Appending stages data in DuckDB vectors. See the [architecture](research/architecture.md) for deliberate limits, including extension callbacks and platform coverage.

Client code is [MIT licensed](LICENSE). Vendored headers retain [DuckDB's MIT notice](pkg/duckdb/src/duckdb/LICENSE). The source archive contains no prebuilt engine. Check the notices for all linked components when distributing an application.
