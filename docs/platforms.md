# Platform support and versions

## Pinned versions

The native and browser clients use the same versions.

| Blood version | DuckDB version |
| --- | --- |
| `0.0.30` | `2.0.1` |

The native client uses the unstable v2 C API (`DUCKDB_V2_API_ALLOW_UNSTABLE`). The browser client checks the engine version and the `wasm_eh` platform at startup. See the [browser dependencies](../web/package.json) for the exact DuckDB-Wasm package.

## Package and build tools

| Component | Version / pin | Notes |
| --- | --- | --- |
| Bloody Duck | `0.2.2` | Experimental (`v0.2.2`). Single `master` source repository with GitHub Release assets for the browser Wasm ZIP and Windows `/MD` static libraries. |
| Node.js (web workspace/tests) | `>= 22.16` | Build/test only. |
| Python (maintainer tools) | `>= 3.9` | Source-checkout build and packaging scripts only. |

## Target matrix

| Target | Package path (`master` / `@v0.2.2`) | Compiler and tools | Runtime dependencies | Verified in CI | Not yet verified |
| --- | --- | --- | --- | --- | --- |
| Linux x86-64 (glibc, x86-64-v3 / AVX2) | `pkg/duckdb` (+ `LIBRARY_PATH`) | Clang 18+ and libstdc++ development files | System glibc and libstdc++ for ordinary package builds (with runtime `INSTALL`/`LOAD` extension support); source checkout also supports static glibc builds (`dlopen` extensions safely disabled). Pre-`main()` CPU guard exits cleanly on non-x86-64-v3 CPUs for executables and static-embedded DSOs (for DSOs linking a separate `libduckdb.so`, the host executable must enforce x86-64-v3). | Yes (`scripts/ci-linux.sh`: static/shared tests, native bridge, cache, ownership, consumer, docs, and installation checks) | Non-x86-64-v3 hardware (CPU guard verified under QEMU); ASan/UBSan/TSan run only in `scripts/verify-release.sh`, not in CI workflows |
| macOS 15+ Apple Silicon | `pkg/duckdb` (+ `LIBRARY_PATH`) | Xcode Command Line Tools (ARM64 terminal) | Apple system runtimes (with runtime `INSTALL`/`LOAD` extension support) | Yes (CI build and checks; ad hoc signature only) | Developer ID / notarization; Intel macOS |
| Windows x64 (x86-64-v3 / AVX2) | `pkg/duckdb` (+ `LIB`) | LLVM Clang 16+, LLD, and Visual Studio C++ Build Tools with the Windows SDK, in an x64 Developer PowerShell | Microsoft C runtime (`/MD` static archive from release, with runtime `INSTALL`/`LOAD` extension support); standalone source bundle links static `/MT` (also with `INSTALL`/`LOAD` support). Pre-`main()` CPU guard exits cleanly on non-x86-64-v3 CPUs. | Yes (Windows Server runner only, including live `INSTALL`/`LOAD` checks) | Windows 10/11 desktop; publisher signature |
| Browser Wasm | `web/duckdb.web` (+ release browser ZIP) | Blood 0.0.30 with Clang WebAssembly target and `wasm-ld` (no `--allow-ffi` needed for `duckdb.web`) | HTTPS or `localhost`, `.wasm` as `application/wasm`, `.js` as `text/javascript`, CSP, same-origin workers and extensions | Yes (Chromium, Firefox, WebKit in Playwright container `mcr.microsoft.com/playwright:v1.66.1-noble`; manual dispatch checks live public S3) | Automated CI for private Amazon S3 credentials/STS; persistent storage (disabled) |

For installation commands on each target, see the [quickstart](../examples/quickstart/README.md) and [README](../README.md#install-in-your-application).

## Single-branch packages and lockfiles

- All Blood packages (`pkg/duckdb`, `pkg/arrow`, `pkg/sql-duckdb`, `web/duckdb.web`) live on `master` with zero prebuilt binaries in Git.
- One `package.lock` works across Linux, macOS, and Windows because the platform static archives are downloaded from GitHub Releases and passed via `LIBRARY_PATH` or `LIB`.
- Pin all Bloody Duck dependencies (`duckdb`, `duckdb.arrow`, `duckdb.sql`) to the same release tag (for example `@v0.2.2`).

## Source-checkout build tools

Native applications download verified DuckDB v2.0.1 static archives from GitHub Releases (no Python or compiler wrappers needed), and browser applications unpack `bloody-duck-0.2.2-browser.zip` from the GitHub Release. Building from the source checkout on `master` additionally requires:

- **All platforms:** Blood 0.0.30, Git, curl, and Python 3 (`python3` on Unix, `python` on Windows; maintainer tools require Python 3.9+).
- **Linux x86-64:** Clang 18+, static glibc and libstdc++ toolchain, Bash, tar, gzip, coreutils, util-linux `flock`, and binutils. (Linking DuckDB's official static `.a` archives with `ld.lld` prints harmless `--icf=safe conservatively ignores SHT_LLVM_ADDRSIG ... with sh_link=0` warnings from upstream `ld -r` objects.)
- **macOS 15+ Apple Silicon:** Xcode Command Line Tools.
- **Windows x64:** LLVM Clang 16+, LLD (`clang.exe` and `lld-link.exe` on `PATH`), Visual Studio C++ Build Tools with the Windows SDK, `pwsh`, and `dumpbin.exe` (used by `scripts/build-native.py`).

## Engine and client limits

| Area | Limit |
| --- | --- |
| Native transactions | No savepoints in DuckDB 2.0.1. Keep `Connection.tx` and `sql.tx` flat. |
| Native concurrency | Tasks can borrow a `Database` or `Pool`, with [one connection each](native-guide.md#run-queries-in-parallel). `duckdb.sql` runs queries one at a time. CI tests parallel queries on Linux, macOS and Windows Server. No async scheduling or custom SQL functions. |
| Browser storage | No OPFS or persistent storage. |
| Browser Wasm module | App Wasm module must be a `cdylib` with no imports; `attach`/`exchange` (not `loadApplication`) validates the four functions `blood_alloc`, `blood_free`, `duckdb_next`, `duckdb_receive`, plus `memory` (`WebAssembly.Memory`) and a nonzero `bigint` handle. |
| Browser adapters | No native callbacks or native `duckdb.sql` adapter in the browser. |
| Browser extensions | Only signed `json` and `parquet` served from the page origin at `extensions/v2.0.1/wasm_eh/`. |

## Next

- [Native guide](native-guide.md)
- [Browser guide](browser.md)
- [Deployment](deployment.md)
- [Errors and troubleshooting](errors.md)
- [Build from source](../README.md#build-from-source)
