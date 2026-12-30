# AGENTS.md

Maintainer guide for coding agents working on Bloody Duck. For end-user installation and API usage, see [README.md](README.md) and [pkg/duckdb/skills/bloody-duck/SKILL.md](pkg/duckdb/skills/bloody-duck/SKILL.md).

## Overview & Rules

- **Single branch, zero binaries in Git:** All development and all four Blood packages live on `master`. Never commit prebuilt DuckDB `.a`/`.lib`/`.so`/`.dylib`/`.dll` archives, `.wasm` artifacts, or `build/` outputs. Release archives (`bloody-duck-<ver>-browser.zip`, `duckdb-<ver>-windows-x64-md.tar.gz`) live on GitHub Releases.
- **Pinned toolchains:** Targets **Blood `0.0.28`** and **DuckDB `2.0.1`** (browser: `@duckdb/duckdb-wasm@1.33.1-dev136.0`).
- **Keep user docs and skill in sync:** Any user-facing install, API, or behavior change must update [README.md](README.md), relevant `docs/*.md`, and [pkg/duckdb/skills/bloody-duck/SKILL.md](pkg/duckdb/skills/bloody-duck/SKILL.md).
- **No real credentials in repo or tests:** All automated tests use synthetic markers only. Live/private S3 checks are opt-in and read secrets strictly from stdin.

## Repository Layout

- **Native workspace** ([workspace.blood](workspace.blood)):
  - `pkg/duckdb` (`duckdb`): Core native DuckDB v2.0.1 driver (`src/*.blood` + C bridge `src/*.c`, vendored v2 headers in `src/duckdb/`).
  - `pkg/arrow` (`duckdb.arrow`): Optional zero-copy Arrow adapter over DuckDB's v2 Arrow API.
  - `pkg/sql-duckdb` (`duckdb.sql`): Optional Blood `sql.Db` capability adapter (requires `Clock`).
  - `examples/sales`: Minimal CLI example packaged/tested by [scripts/build-native.py](scripts/build-native.py). Standalone reference examples live in `examples/quickstart` and `examples/typed`.
  - `bench`: Benchmarks and Go/Rust/Python comparisons ([bench/README.md](bench/README.md)).
- **Browser Wasm workspace** ([web/workspace.blood](web/workspace.blood) — separate Blood workspace + `web/package.json`):
  - `web/duckdb.web` (`duckdb.web`): Pure-Blood browser client (wire protocol + Arrow IPC view helpers).
  - `web/host/`: ESBuild-bundled JS bridge, worker host (`engine.js`, `duckdb-private.worker.js`), and release ZIP builder (`build.mjs`, `package.mjs`).
  - `web/example`, `web/files`, `web/stream`, `web/demo`, `web/fixture`: Starter apps, demo page, and browser test fixture.
  - `web/checks/`: Node unit tests, offline Playwright suite (Chromium/Firefox/WebKit), install verification, and opt-in S3 checks.
- **Docs & scripts:** `docs/`, `scripts/`, `tests/`, [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [RELEASING.md](RELEASING.md).

## Critical Invariants & Gotchas

1. **Strict release file allowlist ([scripts/package-release.py](scripts/package-release.py)):**
   - Adding, renaming, or deleting any tracked source, doc, script, test, or workflow file requires updating `REQUIRED` in [scripts/package-release.py](scripts/package-release.py) — otherwise `package-release.py`, `ci-linux.sh`, and `release.yml` fail closed.
   - `AGENTS.md` is intentionally excluded from release tarballs by `package-release.py`.
2. **Executable doc tests ([scripts/test-docs.sh](scripts/test-docs.sh)):**
   - Scans root `*.md`, `docs/*.md`, `research/*.md`, `pkg/*/*.md`, `bench/*.md`, and `SKILL.md`.
   - Every relative Markdown link must resolve to an existing file.
   - Every fenced Blood code block in those files is compiled and run as a standalone test and must contain **exactly one** test declaration. Avoid partial Blood code fences in root/doc Markdown files.
3. **Native FFI & C bridge ([scripts/check-abi.py](scripts/check-abi.py)):**
   - All raw C bindings live in `pkg/duckdb/src/engine.blood` behind `pub shareable extern service Engine` using single-line, 4-space-indented `priv fn ... = "..."` declarations (parsed strictly by `check-abi.py`).
   - `check-abi.py` compiles all `pkg/duckdb/src/*.c` together in a single C11 `-Wall -Wextra -Werror` translation unit and checks signatures against Clang's AST — avoid colliding `static` symbols across `.c` files.
   - Keep `pkg/duckdb/src/duckdb/LICENSE` and `pkg/duckdb/DuckDB-THIRD-PARTY-NOTICES.txt` checksums in sync when upgrading DuckDB.
4. **Ownership & threading rules ([scripts/test-ownership.sh](scripts/test-ownership.sh)):**
   - Do **not** declare `Database` or `Pool` as `linear struct` (Blood `0.0.28` refuses to share a nominal `linear struct` with `fork`); both enforce linearity through shareable fields (`Mutex<()>` / `Shared<PoolCore>`).
   - `Connection` uses `Cell<bool>` to prevent sharing across parallel workers; `Statement`, `Cursor`, `ColumnBatch`, and `ArrowStream` are `Pinned` to their creating thread.
5. **Browser Wasm invariants:**
   - `web/duckdb.web` must keep `caps: []`, no `--allow-ffi`, and zero Wasm imports on compiled `cdylib` modules.
   - Never retain JS `Uint8Array` views over Wasm memory across calls into Blood (`blood_alloc` / `duckdb_next` can trigger `memory.grow()`).
   - `web/host/build.mjs` requires the unpacked Blood `0.0.28` compiler directory (with `LICENSE`, `THIRD-PARTY-NOTICES.md`, and `UNICODE-LICENSE.txt` beside `blood`) first on `PATH`, plus `wasm-ld` available.
   - Only apps configured with private S3 files may load `duckdb-private.worker.js`.

## Development & Verification Commands

### Native (Linux / macOS — repo root)

```sh
# Fast checks without linking DuckDB
blood check
blood lint
python3 scripts/check-abi.py

# Static and shared test suites (checks ABI, runs release tests, check, lint)
./scripts/test.sh
DUCKDB_LINK=shared ./scripts/test.sh

# Targeted native checks
./scripts/test-ownership.sh
./scripts/test-native.sh --sanitize
./scripts/test-docs.sh
DUCKDB_LIB_DIR="$(./scripts/with-duckdb.sh --lib-dir)" python3 tests/installation.py

# Full PR CI check (Linux)
./scripts/ci-linux.sh
```

On Windows, run commands through `.\scripts\with-duckdb.ps1` in an x64 Developer PowerShell.

### Browser Wasm (from `web/`, Node 22.16+)

```sh
npm ci --ignore-scripts --no-fund --no-audit
blood pkg fetch
BLOOD_NO_VERDICT_CACHE=1 blood test --release
blood check && blood lint
npm run test:node

# Package browser ZIP and verify clean offline install + starter rebuilds
# (ensure unpacked Blood 0.0.28 dir with notices and wasm-ld are first on PATH)
npm run package -- "$(git rev-parse HEAD)"
npm run test:install

# Run offline cross-browser suite (Chromium, Firefox, WebKit)
DUCKDB_WEB_SITE=../build/web/installed npm test
```

Opt-in remote/S3 checks: `npm run test:remote`, `npm run test:presigned`, `web/checks/private-s3.sh` (from repo root).

## Commit Messages

Write commit messages and PR titles using Conventional Commits:

```text
<type>(<scope>): <imperative summary>
```

- **Types:** `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`.
- **Scope:** Name the affected module, subsystem, or package (for example `bridge`, `arrow`, `sql`, `pool`, `bulk`, `web`, `ci`). Use a comma-separated pair (for example `arrow,bridge`) when a commit spans two subsystems, or omit the scope for repo-wide changes.
- **Subject:** Keep it concise (~72 characters max), lowercase, imperative mood, stating the concrete code or behavior change in the diff.
- **Body:** For multi-part or non-obvious commits, include a blank line followed by concise bullet points stating what changed and why, grounded strictly in the technical change itself.

## Cutting a Release

Follow the 2-step automated release runbook in [RELEASING.md](RELEASING.md#cut-a-release-vxyz):

1. Bump versions across manifests, scripts, docs, and `CHANGELOG.md`, then verify and push to `master`:
   ```sh
   python3 scripts/bump-version.py X.Y.Z
   # Update CHANGELOG.md under ## [X.Y.Z]
   python3 scripts/bump-version.py --check X.Y.Z
   git add -A && git commit -m "Release vX.Y.Z" && git push origin master
   ```
2. Dispatch [release.yml](.github/workflows/release.yml) (runs full native + browser CI, reuses or rebuilds the Windows `/MD` archive, builds the browser ZIP + `SHA256SUMS`, and creates a Draft GitHub Release):
   ```sh
   gh workflow run release.yml -f version=X.Y.Z
   ```

For full sanitizer, isolation (`bwrap`), and benchmark release verification, see `./scripts/verify-release.sh` and [RELEASING.md](RELEASING.md).
