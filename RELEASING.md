# Verify a release

## Pull request checks

Every pull request runs the [native workflow](.github/workflows/native.yml) on Ubuntu x86-64, Apple Silicon macOS and Windows x64. A newer revision cancels the preceding run for the same pull request. Checkout is read-only and does not persist credentials. The workflow builds, inspects and runs the sales example, tests the statically linked client and installs all three packages into a separate application on each platform. Linux also runs [shared linking, ABI, ownership, packaging and documentation checks](scripts/ci-linux.sh). The distribution and consumer tests use a local Git snapshot. They run the same Blood commands used by applications, without compiler overrides. Pull requests do not publish binary artifacts.

## Native Blood packages

The platform branches `pkg/linux-x64`, `pkg/macos-arm64` and `pkg/windows-x64` are generated distributions. Keep development on the source branch. The packaging and verification tools below use Python 3.9+ on the maintainer machine. No scripts are shipped with the consumer packages.

Run [package-client.py](scripts/package-client.py) with the checked libraries for your target and an unused destination directory. For example, from a clean Linux checkout with the matching LLVM tools, run the following.

```sh
python3 scripts/package-client.py --test --source "$(git rev-parse HEAD)" -o build/packages/linux-x64
```

Use a clean checkout at the full commit named by `--source`. The builder checks every source byte against that commit. Choose `--target` when assembling a tree for a different host. Supply an existing directory with `--libraries PATH` or set `DUCKDB_BLOOD_LIBRARIES` to use prebuilt archives. Only the exact filenames and SHA-256 digests in [client-libraries.json](scripts/client-libraries.json) are accepted. The builder checks the Git file and Blood package size limits. The native test mode is for the matching host. It runs the distribution workspace and [fresh Git installs](tests/installation.py) before copying any files into the output tree.

The workflow checks out [the pinned native inputs](https://github.com/crazy-treyn/duckdb-blood/tree/0c1d2306d61a80d1d39a3913bd5be3dc44f6bf81) with sparse checkout. To reuse them locally, fetch that commit, extract the target subdirectory with `git archive` into a separate directory, and pass that target directory to `--libraries`.

- **Linux x64** uses the pinned static archives. [compact-linux.sh](scripts/compact-linux.sh) uses LLVM tools to shorten redundant ELF section names, strip unused local symbols and remove stale address-significance metadata. Different LLVM versions can produce different archive indexes. Use the published inputs or repeat the binary verification before updating pins.
- **macOS arm64** uses the four original static archives from DuckDB.
- **Windows x64** needs a separate build when updating DuckDB. Run the manual native workflow with `windows-engine`. [build-windows-engine.ps1](scripts/build-windows-engine.ps1) verifies the upstream source tarball and builds the core, core functions, Parquet and JSON with the same DLL C runtime as Blood. Verify the workflow artifact digest, extract the four libraries into an empty directory, then run `python3 scripts/repack_windows.py INPUT NEW_OUTPUT`. It verifies that the x64 COFF objects and the symbols in each output archive still match the input.

The Windows 2.0.1 [engine build](https://github.com/crazy-treyn/duckdb-blood/actions/runs/51656223242) produced SHA-256 `1b757daafa0a6919536c63d0bb1df7c58577228b6810bc0181b1f54de2c9ccbb` before repacking.

For an engine update, verify the DuckDB license and third-party notices against the pinned upstream source. Keep the native checksums, vendored headers and library version checks in sync. Publish only the prepared trees, preserving the layout, previous package commits and binary attributes, and verify each branch from a fresh application. Check that both optional adapters and the driver resolve to the same revision.

## Native binary bundles

Use the [manual GitHub Actions build](.github/workflows/native.yml) to prepare the sales example for Linux, Apple Silicon macOS or Windows x64. In Actions select **Native DuckDB examples**, then **Run workflow**. Choose a trusted revision and one platform, `both` for macOS and Windows, or `all` for all three. A run uses standard hosted runners and keeps successful artifacts for 14 days. It does not publish a GitHub Release.

For a local build, use a native [development environment](README.md#build-from-source) with Blood 0.0.22 installed from the official archive. Keep the compiler's license and notice files in the installation. Run `python3 scripts/build-native.py` from Linux or macOS, or `python scripts/build-native.py` from an x64 Developer PowerShell on Windows. This builds for the current machine.

The [builder](scripts/build-native.py) compiles the application, inspects the executable, runs it in a fresh directory and checks its exact output. It runs the release suite with the verdict cache disabled and requires every selected test to pass. Each bundle under `build/native/` contains the executable, run instructions, license notices and SHA-256 checksums. These bundles are standalone examples. Applications install the [native Blood package](README.md#install-in-your-application).

| Bundle suffix | Runtime check |
| --- | --- |
| `macos-arm64.tar.gz` | ARM64 Mach-O with an ad hoc signature and only system libraries. Requires Apple Silicon and macOS 15+. No Developer ID or notarization. |
| `windows-x64.zip` | AMD64 PE with system DLL imports only. The C runtime is linked statically. Requires Windows 10/11 x64 with AVX2. No publisher signature. |
| `linux-x64.tar.gz` | ELF with no interpreter or shared libraries. Built on x86-64 Linux with glibc. |

For a downloaded artifact, compare its SHA-256 to the hash printed by the build job before unpacking. In the extracted directory run `./sales` on Unix or `.\sales.exe` in PowerShell. Expect `Revenue: 750 cents` and exit status zero. A Windows Server runner exercises the native Windows ABI. Check on a Windows 10 or 11 desktop before making desktop compatibility claims.

## Browser package and static site

The [browser workflow](.github/workflows/browser.yml) checks the separate [web workspace](web/README.md). It builds the site, checks the generated Git package, installs into a new application and restores it offline. The tests run the installed application in Chromium, Firefox and WebKit in a network-disabled container. The packaged site includes `duckdb-private.worker.js` beside the base worker; the public demo does not load it. The demo and packaged site must have identical bytes. Push and manual builds keep the ZIP for 14 days. Manual runs verifying a published site skip artifact upload because they exercise the already distributed files. Pull request checks skip artifact upload, live public data and private S3 checks.

For a local release build, use Linux, the official Blood 0.0.22 compiler with its notices, Node.js 22.16+ and Info-ZIP. Start in a clean checkout. These are maintainer commands.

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

`npm run build` builds the static demo and test fixtures under `build/web/`. `npm run package` rebuilds and stages only the reviewed files, with checksums and [third-party notices](web/notices/README.md). Supply the full Git revision to enforce clean source and pin the package guide. Omit it only for local experiments or an unpacked source archive. Verify the hash of `build/duckdb-blood-0.1.0-browser.zip` and its extracted `SHA256SUMS`, including both workers, before distribution. `npm test` runs the Node unit checks and the offline browser suite with synthetic private grants. `npm run test:node` runs the Node unit checks alone; `npm run test:presigned` runs the live signed-link check described below.

Use the workflow's pinned Playwright container, or install matching browser dependencies locally. These commands run from `web/` after the installation check.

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

In a local run on 24 December 2026, the packaged site was rebuilt with the final fix, and `npm run test:node` passed 59 tests, the offline suite passed in all three browsers, and the public S3 and Cloudflare R2 checks passed. A statement now settles older work on other connections before it runs, including `prepare()`, because binding a table function reads the private file. Before the fix, with a stream open on connection A, a query on connection B after the grant was revoked still succeeded with a 472-byte Arrow result and 0 network requests. After the fix, all four open-stream scenarios passed in Chromium, Firefox and WebKit. On renewal, B's query made fresh range reads with the renewed grant (12 reads, 246,176 bytes presigned / 246,174 bytes STS) and A's stream rejected. On revocation, B's query was denied by the store (HTTP 403) with 0 rows; after a valid grant returned, both connections queried again with fresh reads (19 reads, 369,264 / 369,261 bytes). The full 16-scenario run is saved at `build/web/private-s3-verification.txt`. GitHub Actions, live AWS and R2 results for this change are pending.

**Live signed links without an account.** Run `npm run test:presigned` in `web/` with the pinned browsers. [Figshare](https://doi.org/10.6084/m9.figshare.35262004.v1) issues short-lived GET URLs for a public research dataset on Cloudflare R2. Each browser must perform direct ranged reads, renew the link after expiry and return the known row count and sum. The test depends on that public service, dataset and CORS policy. R2 uses an S3-compatible API. This run does not exercise Amazon's service or STS.

**Existing private Amazon S3 object.** Use a Parquet object you are authorized to read. Ask the owner for one short-lived presigned GET URL or temporary credentials scoped to the exact key. The bucket needs [CORS](web/README.md#access-renewal-and-cors) for the test page, by default `http://127.0.0.1:4173`. This read-only check creates no bucket or cloud resources.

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

### Publish the browser package

Publish the prepared `build/web/package/` tree on `pkg/wasm32`, preserving the previous package commit and binary attributes. Use the same source, generated tree and `npm run test:install -- <full-package-commit>` for a clean GitHub installation. Rerun the installed browser tests. Dispatch the browser workflow at the same source revision with `published`, `live` and `private_s3` enabled to verify the published checksums, compare contents and test the exact distributed binaries. Blood uses the host Clang and `wasm-ld`, so locally compiled application binaries and ZIP checksums can vary across LLVM versions. Keep development on the source branch.

## Linux source release

Use the toolchain listed in the [README](README.md), including Git, binutils and Python 3.9+. The local Linux repacker also uses llvm-readelf, llvm-objcopy, llvm-ar and llvm-nm. The full verification also needs Clang's address, undefined behavior and thread sanitizer runtimes, an executable temporary filesystem and enough space for several builds. Install Bubblewrap and enable unprivileged user namespaces to run the empty-filesystem check.

```sh
./scripts/verify-release.sh
(cd build && sha256sum --check duckdb-blood-0.1.0.tar.gz.sha256)
```

The verifier builds a deterministic source archive, unpacks it into a clean directory, rebuilds it byte-for-byte and runs the checks below from that copy. It compares the working sources again before placing the archive and checksum in `build/`. The gate never tags, commits or publishes the project. For a packaging-only dry run use `./scripts/package-release.py /path/to/output`.

- **Prerequisites and pins.** Blood 0.0.22, all package versions, MIT notices, vendored header digests, FFI call shapes against Clang's C declarations and locked Blood dependencies.
- **Full workspace.** Static and shared release tests, check and lint. Each test run must report the same positive number executed and passed with no skips or refusals. Blood's test verdict cache is disabled.
- **Memory and threads.** Shared ASan with leak detection, UBSan, client-scoped TSan, guard pages and underflow guards. Separate C probes exercise vector aliases, Arrow layout checks, concurrent file opens, interruption, partial initialization, scalar encodings, deferred schemas and bulk writes under static, shared and ASan/UBSan builds.
- **Consumers.** Check two valid programs and twelve compiler rejection cases, including borrowed Arrow views. Run the packaged driver through Blood's own package manager. Check missing FFI approvals, offline lockfile restores, corruption detection, the versioned skill, SQL, Arrow and Parquet. Also test source builds in static and shared mode. With Bubblewrap, run the fully static executable without host files or network access.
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
        -DSKIP_EXTENSIONS=icu -DBUILD_EXTENSIONS="core_functions;json;parquet"
    cmake --build build --target duckdb --parallel 3
)
./scripts/test-engine-tsan.sh "$work/build/src/libduckdb.so"
```

To include that check in the release gate, set `DUCKDB_TSAN_LIBRARY` to the absolute path of this trusted instrumented library. The [engine test](scripts/test-engine-tsan.sh) checks TSan instrumentation, runs native stress tests and runs the entire Blood suite with `halt_on_error=1`. It leaves the normal library cache untouched. The debug instrumentation, allocator and extension choices differ from the optimized official binaries. A pass checks this configuration and exercised schedules only.

## Maintain the source package

The [packager](scripts/package-release.py) enumerates release files explicitly, including the web workspace, wrapper, test programs, native headers and licenses. Update its list when adding a source file. It rejects unexpected sources and symlinks, normalizes modes and timestamps, and excludes build products and compiler state. New releases need matching versions in all four package manifests, matching library and header pins, updated documentation and a successful run from the candidate archive.

The [client license](LICENSE) and [DuckDB notice](pkg/duckdb/src/duckdb/LICENSE) travel with the source. Applications distributing linked binaries should review notices for the engine, extensions, runtime and toolchain. Static glibc account lookup warnings and LLD warnings about conservative identical code folding in the supplied archives can appear during builds. An upstream Arrow lint advisory about copying `SchemaBudget` can also appear.
