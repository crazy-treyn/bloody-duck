# Releasing Bloody Duck

## Cut a release (`vX.Y.Z`)

Cutting a new release takes two steps: bump the version on `master`, then dispatch the [release workflow](.github/workflows/release.yml).

1. **Bump versions and update `CHANGELOG.md`:**
   ```sh
   python3 scripts/bump-version.py X.Y.Z
   # Edit CHANGELOG.md to describe the release under ## [X.Y.Z]
   python3 scripts/bump-version.py --check X.Y.Z
   git add -A && git commit -m "Release vX.Y.Z" && git push origin master
   ```
   *(Only if upgrading DuckDB itself: update the vendored headers/notices and DuckDB SHA-256 checksums in `README.md`, `SKILL.md`, `examples/quickstart/README.md`, and `scripts/with-duckdb.{sh,ps1}` first.)*

2. **Run the automated release workflow:**
   ```sh
   # Normal release (reuses the verified Windows /MD archive from the previous release):
   gh workflow run release.yml -f version=X.Y.Z

   # Windows /MD archive update (reuse a verified native.yml windows-engine run after pinning its SHA-256 in docs):
   gh workflow run release.yml -f version=X.Y.Z -f reuse_windows_run_id=<NATIVE_RUN_ID>

   # Draft-only rebuild of the Windows /MD static libraries from source:
   gh workflow run release.yml -f version=X.Y.Z -f rebuild_windows_engine=true
   ```
   The workflow verifies all version pins, `CHANGELOG.md`, and (when reusing an archive) that the Windows `/MD` SHA-256 matches `README.md`, `SKILL.md`, and `examples/quickstart/README.md`. It runs the full native suite (including live extension checks) on Ubuntu 24.04, macOS 15, and Windows Server 2025, builds `bloody-duck-X.Y.Z-browser.zip`, runs Playwright on Chromium, Firefox, and WebKit, generates `SHA256SUMS`, and creates a **Draft GitHub Release** (`vX.Y.Z`) with all verified assets attached. Review the draft and click **Publish release** (or pass `-f draft=false` to publish immediately).

## Pull request checks

Every pull request runs the [native workflow](.github/workflows/native.yml) on Ubuntu x86-64, Apple Silicon macOS and Windows x64. A newer revision cancels the preceding run for the same pull request. Checkout is read-only and does not persist credentials. The workflow builds, inspects and runs the sales example, tests the statically linked client and installs all three packages into a separate application on each platform. Linux also runs [shared linking, ABI, ownership, packaging and documentation checks](scripts/ci-linux.sh). The distribution and consumer tests use a local Git snapshot. They run the same Blood commands used by applications, without compiler overrides. Pull requests do not publish binary artifacts.

## Native Blood packages and release archives

All Blood packages (`pkg/duckdb`, `pkg/arrow`, `pkg/sql-duckdb`, `web/duckdb.web`) live directly on `master` with zero prebuilt binaries committed to Git.

- **Linux x64** and **macOS arm64** consumers download official DuckDB v2.0.1 static archives directly from `github.com/duckdb/duckdb/releases/tag/v2.0.1`, verify SHA-256, and pass `LIBRARY_PATH`.
- **Windows x64** needs a `/MD`-compiled DuckDB static archive matching Blood's Windows runtime. When updating DuckDB or the Windows static library set, run the manual native workflow with `windows-engine` (or let PR CI rebuild it when `scripts/build-windows-engine.ps1` changes). [build-windows-engine.ps1](scripts/build-windows-engine.ps1) verifies the upstream source tarball and builds `duckdb_static.lib`, `duckdb_loadable_extensions.lib`, `duckdb_httplib.lib`, `core_functions_extension.lib`, `icu_extension.lib`, `json_extension.lib`, and `parquet_extension.lib` with `/MD`. Publish `duckdb-2.0.1-windows-x64-md.tar.gz` on the GitHub Release; consumers verify its SHA-256, unpack it, and prepend the folder to `LIB`.

The Windows 2.0.1 [engine build](https://github.com/crazy-treyn/bloody-duck/actions/runs/52208013450) produced `duckdb-2.0.1-windows-x64-md.tar.gz` (7 libraries including `icu_extension`, `duckdb_loadable_extensions`, and `duckdb_httplib`) with SHA-256 `9290acb93fc9ad0c743c5974dbcd64267534a92bea22ab84c4a61eb468fb68ad`.

For an engine update, verify the DuckDB license and third-party notices against the pinned upstream source. Keep the documented SHA-256 checksums, vendored headers and library version checks in sync, tag the release on `master`, attach the Windows `/MD` archive and browser ZIP to the GitHub Release, and verify installs on Linux, macOS and Windows.

## Native binary bundles

To prepare the sales example for Linux, Apple Silicon macOS or Windows x64, open the [native workflow](https://github.com/crazy-treyn/bloody-duck/actions/workflows/native.yml) and select **Run workflow**. Choose a trusted revision and one platform, `both` for macOS and Windows, or `all` for all three. A run uses standard hosted runners and keeps successful artifacts for 14 days. It does not publish a GitHub Release.

For a local build, use a native [development environment](README.md#build-from-source) with the unpacked Blood 0.0.28 compiler first on `PATH`. A launcher can select a different default outside the workspace. Keep the compiler's license and notice files in the installation. Run `python3 scripts/build-native.py` from Linux or macOS, or `python scripts/build-native.py` from an x64 Developer PowerShell on Windows. This builds for the current machine.

The [builder](scripts/build-native.py) compiles the application, inspects the executable, runs it in a fresh directory and checks its exact output. It runs the release suite with the verdict cache disabled and requires every selected test to pass. Each bundle under `build/native/` contains the executable, run instructions, license notices and SHA-256 checksums. These bundles are standalone examples. Applications install the [native Blood package](README.md#install-in-your-application).

| Bundle suffix | Runtime check |
| --- | --- |
| `macos-arm64.tar.gz` | ARM64 Mach-O with an ad hoc signature and only system libraries. Requires Apple Silicon and macOS 15+. No Developer ID or notarization. |
| `windows-x64.zip` | AMD64 PE with system DLL imports only. The C runtime is linked statically. Requires Windows x64 with x86-64-v3 (AVX2). Tested in CI on Windows Server only; Windows 10/11 desktop is not yet verified. No publisher signature. |
| `linux-x64.tar.gz` | ELF with no interpreter or shared libraries. Built on x86-64 Linux with glibc; requires x86-64-v3 (AVX2). |

For a downloaded artifact, compare its SHA-256 to the hash printed by the build job before unpacking. In the extracted directory run `./sales` on Unix or `.\sales.exe` in PowerShell. Expect `Revenue: 750 cents` and exit status zero. A Windows Server runner exercises the native Windows ABI. Windows 10/11 desktop is not yet verified; check on a desktop before making desktop compatibility claims.

## Browser package and static site

The [browser workflow](.github/workflows/browser.yml) checks the separate [web workspace](web/README.md). It builds `build/bloody-duck-0.2.2-browser.zip`, installs `web/duckdb.web` directly from `master` into fresh Blood apps, restores them offline, rebuilds all three starters, and runs the installed site in Chromium, Firefox and WebKit in a network-disabled container. The ZIP includes `duckdb-private.worker.js` beside the base worker and `SHA256SUMS`; the public demo does not load the private worker. Push and manual builds keep the ZIP for 14 days. Pull request checks skip artifact upload, live public data and private S3 checks.

For a local release build, use Linux, the unpacked Blood 0.0.28 compiler first on `PATH` with its notices, Node.js 22.16+ and Info-ZIP. Start in a clean checkout. These are maintainer commands.

```sh
cd web
npm ci --ignore-scripts --no-fund --no-audit
blood pkg fetch
BLOOD_NO_VERDICT_CACHE=1 blood test --release
blood check
blood lint
npm run package -- "$(git rev-parse HEAD)"
npm run test:install
```

`npm run build` builds the static demo and test fixtures under `build/web/`. `npm run package` rebuilds and stages only the reviewed files, with checksums and [third-party notices](web/notices/README.md). Supply the full Git revision to enforce clean source and pin the package guide. Omit it only for local experiments or an unpacked source archive. Verify the hash of `build/bloody-duck-0.2.2-browser.zip` and its extracted `SHA256SUMS`, including both workers, before distribution. `npm test` runs the Node unit checks and the offline browser suite with synthetic private grants. `npm run test:node` runs the Node unit checks alone; `npm run test:presigned` runs the live signed-link check described below.

The installation check restores clean sales, CSV and Parquet apps offline, runs their Blood tests and rebuilds each Wasm module from the starter source in `web/{example,files,stream}/app.blood`. Use the workflow's pinned Playwright container, or install matching browser dependencies locally. These commands run from `web/` after the installation check.

```sh
npx --no-install playwright install --with-deps chromium firefox webkit
DUCKDB_WEB_SITE=../build/web/installed npm test
npm run bench
```

Run `npm run test:remote` or dispatch the browser workflow with `live` enabled to [test real S3 reads](web/README.md#query-a-public-s3-object). This sends requests to two public object URLs. Record HTTP ranges, byte totals and query results. If an object changes, verify the new data independently before updating assertions. Use `node checks/server.mjs --remote` for local interactive testing, or omit `--remote` for a policy that only allows requests to the static origin.

### Private S3 checks

The following checks are optional. The default browser suite needs no live storage or cloud credentials.

**Local S3-compatible store.** After a local installation check, run the following from the repository root on Linux x86-64. This is also the browser workflow's `private_s3` input.

```sh
web/checks/private-s3.sh
```

The script uses Docker or Podman, GNU `timeout`, OpenSSL in the container, `curl` and `npm`. It downloads pinned Silo, Parquet and test dependencies. The browsers and private Silo store then run together in a container without external networking. The suite verifies presigned GETs and scoped STS sessions in Chromium, Firefox and WebKit, checks HTTP ranges and denial cases, and exercises grant renewal. It runs 16 scenarios per browser, including `open-stream-presigned-renewal`, `open-stream-sts-renewal`, `open-stream-presigned-revoked` and `open-stream-sts-revoked`. Set `DUCKDB_PRIVATE_S3_TRIALS` to a comma-separated list of exact scenario names or prefixes ending in `*` to run a subset, for example `DUCKDB_PRIVATE_S3_TRIALS='open-stream-*' web/checks/private-s3.sh`. The default site is `build/web/installed`. Set `DUCKDB_WEB_SITE` to an absolute path to test another build. No AWS account is used.

**Live signed links without an account.** Run `npm run test:presigned` in `web/` with the pinned browsers. [Figshare](https://doi.org/10.6084/m9.figshare.35262004.v1) issues short-lived GET URLs for a public research dataset on Cloudflare R2. Each browser must perform direct ranged reads, renew the link after expiry and return the known row count and sum. The test depends on that public service, dataset and CORS policy. R2 uses an S3-compatible API. This run does not exercise Amazon's service or STS.

**Existing private Amazon S3 object.** Use a Parquet object you are authorized to read. Ask the owner for one short-lived presigned GET URL or temporary credentials scoped to the exact key. The bucket needs [CORS](docs/remote-data.md#size-probes-range-reads-and-cors) for the test page, by default `http://127.0.0.1:4173`. This read-only check creates no bucket or cloud resources.

Run `node checks/private-aws.mjs` in `web/` with Chromium installed. Pipe one JSON object from a trusted credential provider over standard input. Avoid credentials or signed URLs in arguments, source, CI, logs and traces. The checker accepts either of these shapes.

```json
{
  "url": "<presigned HTTPS GET URL>",
  "expectedRows": 100000
}
```

```json
{
  "uri": "s3://<bucket>/<key>",
  "region": "<region>",
  "credentials": {
    "accessKeyId": "<temporary access key id>",
    "secretAccessKey": "<temporary secret access key>",
    "sessionToken": "<temporary session token>",
    "expiration": "<ISO-8601 future time>"
  },
  "expectedRows": 100000
}
```

`expectedRows` is optional. Use `origin` to select another allowed loopback origin with an explicit port. The check serves `build/web/site` or `DUCKDB_WEB_SITE` and runs a Blood row-count query in Chromium. It requires signed HTTP 206 range reads and confirms that an anonymous ranged GET to the same object returns 403. The denial check runs in Node and does not depend on CORS for error responses. The checker reports only a pass or a sanitized failure.

### Publish the browser bundle

Attach `build/bloody-duck-0.2.2-browser.zip` and `build/bloody-duck-0.2.2-browser.zip.sha256` to the GitHub Release for the tagged commit on `master`. Blood uses the host Clang and `wasm-ld`, so locally compiled application binaries and ZIP checksums can vary across LLVM versions. Keep development on `master`.

## Linux source release

Use the toolchain listed in the [README](README.md), including Git, binutils and Python 3.9+. The full verification also needs Clang's address, undefined behavior and thread sanitizer runtimes, an executable temporary filesystem and enough space for several builds. Install Bubblewrap and enable unprivileged user namespaces to run the empty-filesystem check.

```sh
./scripts/verify-release.sh
(cd build && sha256sum --check bloody-duck-0.2.2.tar.gz.sha256)
```

The verifier builds a deterministic source archive, unpacks it into a clean directory, rebuilds it byte-for-byte and runs the checks below from that copy. It compares the working sources again before placing the archive and checksum in `build/`. The gate never tags, commits or publishes the project. For a packaging-only dry run use `./scripts/package-release.py /path/to/output`.

- **Prerequisites and pins.** Blood 0.0.28, all package versions, MIT notices, vendored header digests, FFI call shapes against Clang's C declarations and locked Blood dependencies.
- **Full workspace.** Static and shared release tests, check and lint. Each test run must report the same positive number executed and passed with no skips or refusals. Blood's test verdict cache is disabled.
- **Memory and threads.** Shared ASan with leak detection, UBSan, client-scoped TSan, guard pages and underflow guards. `tests/native_stress.c` and `tests/bulk.c` run under static, shared and ASan/UBSan builds; `tests/vector_views.c` and `tests/arrow_layout.c` include C helpers directly and run once with plain Clang flags (no DuckDB linkage or sanitizers).
- **Consumers.** Check valid ownership patterns and expected compiler rejections, including the lifetime of borrowed Arrow views. Test the quickstart and typed CLI from the installed driver. Run the packaged driver through Blood's own package manager. Check missing FFI approvals, offline lockfile restores, corruption detection, the versioned skill, SQL, Arrow and Parquet. Also test source builds in static and shared mode. With Bubblewrap, run the fully static executable without host files or network access.
- **Distribution.** Compile and run the documentation and agent skill examples. Verify skill discovery from an installed package. Check the original C and Blood probe, inspect ELF dependencies, run each extension combination, time checked application workloads, compare peak memory during long scans and measure real clean builds, unchanged builds, edits and linking. See [benchmark methodology](bench/README.md).

`DUCKDB_TEST_ISOLATED=1` requires Bubblewrap and runs the external static consumer in an empty filesystem with no network. The default enables it when `bwrap` is installed. Set `DUCKDB_TEST_ISOLATED=0` only when skipping this coverage intentionally. `DUCKDB_COMPILE_SAMPLES` controls the number of compile trials and defaults to five. Set `TMPDIR` to an executable directory outside the repository on the filesystem you normally build on. A slow or busy host can dominate build measurements.

## Test the engine under ThreadSanitizer

The standard verification uses official DuckDB binaries. Their C++ code is uninstrumented. TSan intercepts operations such as `memcpy` and `pread` but cannot observe all synchronization within the stock library. The ordinary TSan pass sets `ignore_noninstrumented_modules=1` so the client and its compiled C helpers are checked without treating those library interceptors as full engine coverage.

For the independent check, build the same DuckDB tag with TSan. This additional C++ build is only for engine diagnostics. Run from the client repository root. It requires CMake, Make, Clang++, LLD and several GiB of free disk space. Adjust the parallelism for the host.

```sh
work=$(mktemp -d "$HOME/duckdb-tsan.XXXXXXXX")
(
    cd "$work" || exit 1
    set -eu
    curl -fsSL --retry 3 https://codeload.github.com/duckdb/duckdb/tar.gz/refs/tags/v2.0.1 -o source.tar.gz
    echo '1deae9d4917bd069c46c25c6ddbe51a2ef06cc7c12e6a10132af4fa0fb834a14  source.tar.gz' | sha256sum --check
    tar -xzf source.tar.gz
    cmake -S duckdb-2.0.1 -B build \
        -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ -DCMAKE_BUILD_TYPE=TSan \
        -DCMAKE_CXX_FLAGS_TSAN="-O0 -gline-tables-only -DNDEBUG" \
        -DCMAKE_C_FLAGS_TSAN="-O0 -gline-tables-only -DNDEBUG -fsanitize=thread" \
        -DCMAKE_SHARED_LINKER_FLAGS=-fuse-ld=lld -DDUCKDB_EXPLICIT_VERSION=v2.0.1 \
        -DENABLE_SANITIZER=OFF -DENABLE_UBSAN=OFF -DENABLE_THREAD_SANITIZER=ON \
        -DENABLE_JEMALLOC=OFF -DBUILD_UNITTESTS=OFF -DBUILD_SHELL=OFF \
        -DBUILD_EXTENSIONS="core_functions;icu;json;parquet"
    cmake --build build --target duckdb --parallel 3
)
./scripts/test-engine-tsan.sh "$work/build/src/libduckdb.so"
```

To include that check in the release gate, set `DUCKDB_TSAN_LIBRARY` to the absolute path of this trusted instrumented library. The [engine test](scripts/test-engine-tsan.sh) checks TSan instrumentation, runs native stress tests and runs the entire Blood suite with `halt_on_error=1`. It leaves the normal library cache untouched. The debug instrumentation, allocator and extension choices differ from the optimized official binaries. A pass checks this configuration and exercised schedules only.

## Maintain the source package

The [packager](scripts/package-release.py) enumerates release files explicitly, including the web workspace, wrapper, test programs, native headers and licenses. Update its list when adding a source file. It rejects unexpected sources and symlinks, normalizes modes and timestamps, and excludes build products and compiler state. New releases need matching versions in all four package manifests, matching library and header pins, updated documentation and a successful run from the candidate archive.

The [client license](LICENSE) and [DuckDB notice](pkg/duckdb/src/duckdb/LICENSE) travel with the source. Applications distributing linked binaries should review notices for the engine, extensions, runtime and toolchain. Static glibc account lookup warnings and LLD warnings about conservative identical code folding in the supplied archives can appear during builds. An upstream Arrow lint advisory about copying `SchemaBudget` can also appear.
