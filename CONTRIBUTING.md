# Contributing to Bloody Duck

Development happens on `master`. Keep pull requests small and include tests and documentation for behavior changes.

## Build and test

Install [Blood 0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25), Git, curl and the toolchain for your target from the [build instructions](README.md#build-from-source).

Native checks from the repository root:

```sh
blood pkg fetch
./scripts/with-duckdb.sh blood build sales.main --release -o build/sales
./build/sales
./scripts/with-duckdb.sh blood test --release
```

On Windows use the PowerShell wrapper in an x64 Developer PowerShell; see the [Windows build steps](README.md#windows). To build and verify the standalone sales bundle, run `python3 scripts/build-native.py` on Linux or macOS, or `python scripts/build-native.py` on Windows. See [native binary bundles](RELEASING.md#native-binary-bundles).

Web checks from `web/` with Node.js 22.16+:

```sh
npm ci --ignore-scripts --no-fund --no-audit
blood pkg fetch
BLOOD_NO_VERDICT_CACHE=1 blood test --release
blood check
blood lint
npm run test:node
npm test
npm run package -- "$(git rev-parse HEAD)"
npm run test:install
```

`npm run test:node` runs the Node unit checks alone. `npm test` also runs the offline browser suite and needs the Playwright browsers; use the pinned Playwright container from the browser workflow or install matching browser dependencies locally. `npm run package` needs a full Git revision for a clean package.

Run `bash scripts/test-docs.sh` from the repository root after changing documentation. Changes to web docs must pass this check.

## Single-branch layout

All Blood packages (`pkg/duckdb`, `pkg/arrow`, `pkg/sql-duckdb`, `web/duckdb.web`) live on `master` with zero prebuilt binaries in Git. Release archives (`bloody-duck-0.2.1-browser.zip` and `duckdb-2.0.1-windows-x64-md.tar.gz`) are published on GitHub Releases as described in [RELEASING.md](RELEASING.md).

## Tests and pull requests

Tests and pull requests must not use real cloud credentials or signed URLs. Use synthetic markers only. Live data checks are opt-in and are not part of the default test suite:

- `npm run test:remote` reads public Parquet objects over the network.
- `npm run test:presigned` checks a live signed link on Cloudflare R2.
- `web/checks/private-s3.sh` runs both private authorization methods against a local S3-compatible store without AWS credentials.
- `node checks/private-aws.mjs` is an optional manual checker for an existing Amazon S3 object. Pass credentials or a presigned URL only through its standard input as described in [RELEASING.md](RELEASING.md#private-s3-checks). Never commit them or place them in source, arguments, CI, logs or traces.
