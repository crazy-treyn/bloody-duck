# Security

## Supported versions

Bloody Duck `0.1.2` is experimental and pre-1.0. We publish security fixes on `master` and new release tags.

## Report a vulnerability

Report vulnerabilities privately through GitHub's [private vulnerability reporting](https://github.com/crazy-treyn/bloody-duck/security/advisories/new). Do not open a public issue, discussion or pull request for a vulnerability.

Include the affected revision, impact, reproduction steps and relevant configuration. Never paste presigned URLs, access keys, session tokens or private data into issues, pull requests, discussions or other public reports.

## Security model

### SQL trust boundary

- SQL passed to the native or browser engine must be trusted. Both engines can read, write, and attach files within their configured scope and are **not** sandboxes for untrusted SQL.
- Always bind application data with parameters (`?`, `$name`, or Blood SQL interpolation) rather than concatenating untrusted text into SQL.
- Use process isolation if you must run untrusted SQL or untrusted inputs.

### Native defaults and limits

- `duckdb.Config.external_access` defaults to `true`, even for in-memory databases. Setting `external_access: false` sets `enable_external_access=false` and restricts engine file operations, but does not make arbitrary SQL safe.
- `read_only: true` protects the initially attached database file against writes, but still permits temporary tables, file exports (`COPY ... TO`), and other attachments when `external_access` is `true`.
- `autoinstall_extensions` defaults to `false`. Statically linked `core_functions`, `json`, and `parquet` extensions are registered process-wide when the first database opens (no network downloads); `external_access: false` still blocks Parquet and JSON filesystem reads/writes while allowing in-memory JSON functions.
- `memory_limit` limits DuckDB's buffer manager only; it does not cap total process memory or owned Blood allocations.
- The native driver provides no network-service layer of its own, though SQL can access local files within the configured scope.

### Browser host controls

- The browser host runs single-threaded (`maximumThreads: 1`), disables persistent storage (OPFS), sets `arrowLosslessConversion: true`, and disables `autoinstall_known_extensions`, `autoload_known_extensions`, `allow_community_extensions`, `allowUnsignedExtensions`, and extension repositories (`allow_extension_repositories = 'forbidden'`).
- When `files: true`, `allowed_directories` is restricted to `['files/']` (which permits reading and writing inside `files/`, for example `COPY ... TO 'files/result.parquet'`). Explicit remote and granted aliases are listed in `allowed_paths`, and `enable_external_access` is then set to `false`.
- Extensions must be signed `json` or `parquet` files served from the page origin at `extensions/v2.0.1/wasm_eh/`. Serve with `X-Content-Type-Options: nosniff`, `application/wasm` for `.wasm`, and a strict Content Security Policy (CSP).
- Pin trusted object origins in `connect-src` (using the exact URL/path without signed query strings), allow your signing/identity endpoint on the page, and never run from `file://`. No COOP/COEP headers are required. See [deployment](docs/deployment.md).

### Public and private remote files (browser)

- **Public files** (`remoteFiles` HTTPS URLs): HTTPS only, CORS for the page origin, byte ranges, direct responses without redirects, and read-only named aliases. `allowFullReads` applies only to public files. A synchronous HTTP request can block the worker; enforce a deadline and call `host.terminate()` if needed.
- **Private S3 files** (experimental): use short-lived presigned GET URLs or temporary credential providers from your authenticated backend. Never embed permanent credentials in browser code. Scope IAM to the exact object keys (plus KMS as needed). Treat presigned URLs as bearer credentials and keep them out of SQL, logs, telemetry, caches, and builds.
- Anyone with access to the page can use an active grant until it expires. Real signed URLs and credentials are never registered in DuckDB SQL or settings—only read-only aliases are exposed.
- The private runtime rejects redirects, denials, writes/truncates, read-write opens, and invalid byte ranges. Grant invalidations fail closed, and provider failures return generic messages (`'Private file authentication failed'` or `'Private file authentication timed out'` after 5,000 ms) without exposing provider causes. See [remote data](docs/remote-data.md).

### Errors, logging, and notices

- Error messages from DuckDB or the host may include SQL text, URLs, or data values. Redact errors before collecting telemetry or logs, and never log or persist temporary credentials or presigned URLs.
- When distributing applications, keep the [client license](LICENSE), [DuckDB license](pkg/duckdb/src/duckdb/LICENSE), and [third-party notices](pkg/duckdb/DuckDB-THIRD-PARTY-NOTICES.txt). Browser deployments must keep `NOTICE.txt` (from `bloody-duck-0.1.2-browser.zip`).

### Non-goals

This project does not sandbox untrusted SQL, cap total process memory, provide encrypted storage, or guarantee protection against malicious local files, compromised browser origins, or expensive SQL queries.
