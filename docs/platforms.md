# Platform support and versions

Supported native and browser targets, pinned versions, build-only prerequisites, and verification status for duckdb-blood.

This project is experimental, pre-1.0, and unreleased. It is pinned to Blood 0.0.23 and DuckDB 2.0.1.

## Pinned versions

| Component | Version / pin | Notes |
| --- | --- | --- |
| Blood | `0.0.23` | Required toolchain for native and browser packages. |
| DuckDB (native) | `2.0.1` | Uses the unstable v2 C API (`DUCKDB_V2_API_ALLOW_UNSTABLE`). |
| DuckDB-Wasm (browser) | `2.0.1` in `@duckdb/duckdb-wasm` `1.33.1-dev136.0` | Handshake verifies `version() == v2.0.1` and `PRAGMA platform == wasm_eh`. |
| Package version | `0.1.0` | Unreleased; no release tag, GitHub Release, or prebuilt native bundles are published. |
| Node.js (web workspace/tests) | `>= 22.16` | Build/test only. |
| Python (maintainer tools) | `>= 3.9` | Source-checkout build and packaging scripts only. |

## Target matrix

| Target | Package branch | Compiler and tools | Runtime dependencies | Verified in CI | Not yet verified |
| --- | --- | --- | --- | --- | --- |
| Linux x86-64 (glibc, AVX2) | `pkg/linux-x64` | Clang 16+ and libstdc++ development files | System glibc and libstdc++ for ordinary package builds; source checkout also supports static glibc builds | Yes (`scripts/ci-linux.sh`: static/shared tests, native bridge, cache, ownership, consumer, docs, and package-client checks) | Non-AVX2 CPUs; ASan/UBSan/TSan run only in `scripts/verify-release.sh`, not in CI workflows |
| macOS 15+ Apple Silicon | `pkg/macos-arm64` | Xcode Command Line Tools (ARM64 terminal) | Apple system runtimes | Yes (CI build and checks; ad hoc signature only) | Developer ID / notarization; desktop verification; Intel macOS |
| Windows x64 (AVX2) | `pkg/windows-x64` | LLVM Clang 16+, LLD, and Visual Studio C++ Build Tools with the Windows SDK, in an x64 Developer PowerShell | Microsoft C runtime (`/MD` for package builds); standalone source bundle links static `/MT` | Yes (Windows Server runner only) | Windows 10/11 desktop; publisher signature |
| Browser Wasm | `pkg/wasm32` | Blood 0.0.23 with Clang WebAssembly target and `wasm-ld` (no `--allow-ffi` needed for `duckdb.web`) | HTTPS or `localhost`, `.wasm` as `application/wasm`, `.js` as `text/javascript`, CSP, same-origin workers and extensions | Yes (Chromium, Firefox, WebKit in Playwright container `mcr.microsoft.com/playwright:v1.66.1-noble`; manual dispatch checks live public S3) | Automated CI for private Amazon S3 credentials/STS; persistent storage (disabled) |

For installation commands on each target, see the [quickstart](../examples/quickstart/README.md) and [README](../README.md#install-in-your-application).

## Package branches and lockfiles

- Each generated platform branch (`pkg/linux-x64`, `pkg/macos-arm64`, `pkg/windows-x64`, `pkg/wasm32`) ships precompiled artifacts for one target so builds fetch only what they need. Do not edit these branches directly.
- One `package.lock` selects one platform. Blood 0.0.23 has no target selector for Git dependencies. Keep separate manifest/lock pairs for concurrent multi-target builds.
- Keep all DuckDB dependencies (`duckdb`, `duckdb.arrow`, `duckdb.sql`) on the same branch or exact Git commit SHA.
- Blood package trees must be at most 256 MiB, and individual GitHub blobs must be under 100 MiB.

## Source-checkout build tools

Application packages already include compiled DuckDB archives and do not need Python, compiler wrappers, or extra downloads. Building from the source checkout on `master` additionally requires:

- **All platforms:** Blood 0.0.23, Git, curl, and Python 3 (`python3` on Unix, `python` on Windows; maintainer tools require Python 3.9+).
- **Linux x86-64:** Clang 16+, static glibc and libstdc++ toolchain, Bash, tar, gzip, coreutils, util-linux `flock`, and binutils. Local Linux repacking also uses `llvm-readelf`, `llvm-objcopy`, `llvm-ar`, and `llvm-nm`.
- **macOS 15+ Apple Silicon:** Xcode Command Line Tools.
- **Windows x64:** LLVM Clang 16+, LLD (`clang.exe` and `lld-link.exe` on `PATH`), Visual Studio C++ Build Tools with the Windows SDK, `pwsh`, and `dumpbin.exe` (used by `scripts/build-native.py`).

## Engine and client limits

| Area | Limit |
| --- | --- |
| Native transactions | No savepoints in DuckDB 2.0.1. Keep `Connection.tx` and `sql.tx` flat. |
| Native concurrency | Tasks can borrow a `Database` or `Pool`, with [one connection each](native-guide.md#run-queries-in-parallel). `duckdb.sql` runs queries one at a time. Parallel queries have not been tested on macOS or Windows yet. No async scheduling or custom SQL functions. |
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
