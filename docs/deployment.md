# Deployment, CSP, and limits

Static-hosting requirements, HTTP headers, Content Security Policy (CSP), and exact operational limits for browser (`duckdb.web`) deployments, plus a pointer to native packaging.

This project is experimental and pre-1.0 (`v0.2.3`). It is pinned to Blood 0.0.30 and DuckDB 2.0.1.

For native executable deployment and static/shared linking, see [deployment and iteration](../README.md#deployment-and-iteration).

## Browser files to serve together

Unpack `bloody-duck-0.2.3-browser.zip` from the [v0.2.3 GitHub Release](https://github.com/crazy-treyn/bloody-duck/releases/tag/v0.2.3) and keep these runtime files together at the same origin:

- `engine.js`
- `duckdb-browser-base.worker.js`
- `duckdb-private.worker.js` (fetched only when private files are configured)
- `duckdb-base.wasm`
- `NOTICE.txt` (combined client, DuckDB, Blood, and browser component notices)
- `extensions/v2.0.1/wasm_eh/json.duckdb_extension.wasm` (if using `extensions: ['json']`)
- `extensions/v2.0.1/wasm_eh/parquet.duckdb_extension.wasm` (if using `extensions: ['parquet']`)
- Your own application Wasm (for example `sales.wasm`), HTML, JS, and CSS

For a custom app on Linux or macOS, start with an empty site directory. This copies the runtime without the bundled demo pages. Add your own entry page, script, styles and compiled Wasm. Omit `extensions` if the app uses neither JSON nor Parquet.

```sh
curl -fsSL https://github.com/crazy-treyn/bloody-duck/releases/download/v0.2.3/bloody-duck-0.2.3-browser.zip -o browser.zip
unzip -q browser.zip -d unpacked
mkdir site
cp unpacked/engine.js unpacked/duckdb-base.wasm unpacked/NOTICE.txt site/
cp unpacked/duckdb-browser-base.worker.js unpacked/duckdb-private.worker.js site/
cp -R unpacked/extensions site/
```

Do not serve from `file://`. Use HTTPS or `localhost`. No COOP/COEP headers or `SharedArrayBuffer` are required.

## MIME types and headers

Matches the verified local test server in [web/checks/server.mjs](../web/checks/server.mjs):

| Extension / header | Value |
| --- | --- |
| `.html` | `text/html; charset=utf-8` |
| `.css` | `text/css` |
| `.js` | `text/javascript` |
| `.wasm` | `application/wasm` |
| `.svg` | `image/svg+xml` |
| `.txt` | `text/plain; charset=utf-8` |
| `X-Content-Type-Options` | `nosniff` |
| `Cache-Control` | `no-store` (used in the test server) |

## Content Security Policy (CSP)

Send CSP on both the page and worker scripts. Example policy from `web/checks/server.mjs`:

```text
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; connect-src 'self' <exact object URL or path>; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'
```

- Pin trusted remote object origins in `connect-src` using exact URLs or paths (without signed query strings), because redirects can occur before worker checks.
- Allow your signing or identity endpoint in `connect-src` if your page calls one.
- Extensions must be served from the page origin (`"Serve the DuckDB host and extensions from the page origin"`).
- Serve no symbolic links from the static site root (`server.mjs` rejects them).

## Browser limits

| Limit | Value | Notes |
| --- | --- | --- |
| `MAX_HEADER_BYTES` / `HEADER_LIMIT` | `1,048,576` (1 MiB) | JSON request header limit; excludes the 4-byte frame length. |
| `MAX_DATA_BYTES` / `DATA_LIMIT` | `16,777,216` (16 MiB) | Blood bridge exchange limit per payload/response. |
| `MAX_QUEUE_BYTES` / `QUEUE_LIMIT` | `33,554,432` (32 MiB) | Maximum queued request bytes in Blood client / JS protocol. |
| `MAX_PENDING` / `REQUEST_LIMIT` | `256` | Maximum concurrent in-flight requests. |
| `MAX_RESOURCES` | `1,024` | Maximum live connections, statements, and streams in host. |
| `openEngine` `maxBytes` | Default 16 MiB; range `1..67,108,864` (64 MiB) | Covers responses, file reads and Arrow stream batches (schema + batch). Sets the default upload limit. |
| `maxUploadBytes` | Defaults to `maxBytes`, up to 64 MiB | Only `registerFile` input. For a file over 16 MiB, [register on the attached host](browser.md#larger-local-files). |
| `attach` `maxBytes` | Max `16,777,216` (16 MiB) | Rejected above 16 MiB with `RangeError('The Blood bridge supports at most 16 MiB per response')`. |
| Startup timeout | `60,000` ms | `"DuckDB startup timed out"`. |
| Private auth timeout | `5,000` ms | `PRIVATE_TIMEOUT`; `"Private file authentication timed out"`. |
| Private grant refresh margin | `min(60_000, (expiresAt - now) / 4)` ms | Reuses grant until refresh is due. |
| Protocol error message cap | `4,096` characters | Status `1` failure messages are truncated in `failure()`. |
| File name grammar | `/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/` | Simple ASCII name, max 255 bytes. Local buffers are exposed in SQL as `files/<name>`; remote and private aliases are exposed as `remote/<name>`. |

## Notices and packaging

The browser build (`web/host/build.mjs`) concatenates the client `LICENSE`, the DuckDB `LICENSE`, DuckDB third-party notices, the Blood license and notices, and `web/notices/{README.md,JavaScript.txt,WebAssembly.txt}` into a single `NOTICE.txt` shipped at the root of `bloody-duck-0.2.3-browser.zip`. Keep `NOTICE.txt` with your deployment.

## Next

- [Browser guide](browser.md)
- [Remote data (S3)](remote-data.md)
- [Errors and troubleshooting](errors.md)
- [Platform support](platforms.md)
- [Security](../SECURITY.md)
