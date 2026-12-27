# Remote data in the browser

Reference for reading public HTTPS Parquet files and experimental private S3 objects from DuckDB-Wasm (`duckdb.web` and `engine.js`).

This project is experimental, pre-1.0, and unreleased. It is pinned to Blood 0.0.24 and DuckDB-Wasm 2.0.1 in `@duckdb/duckdb-wasm` `1.33.1-dev136.0`. Private S3 reads are experimental and read-only.

**What you need:** `extensions: ['parquet']` served from the page origin (see [browser guide](browser.md)), HTTPS bucket CORS for your exact page origin, and `connect-src` CSP entries for the exact object URL/path (see [deployment](deployment.md)).

## Public remote files

Pass `remoteFiles: { alias: publicHttpsUrl }` to `attach` or `openEngine`, then query `read_parquet('remote/<alias>')` in SQL.

- Public URLs accept WHATWG HTTPS URLs (including uppercase, Unicode, and raw spaces) without user information or fragments, and are canonicalized through `url.href`. Strict canonical equality is required only for private presigned URLs and S3 endpoints.
- Aliases must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/` and be distinct across `remoteFiles` and `presignedFiles` (`TypeError('File aliases must be distinct')`).
- Public reads require CORS for the page origin, `HEAD` and `GET`, single byte ranges, readable `Content-Length`, and direct responses without redirects.
- The host sets `forceFullHTTPReads: false` and `allowFullHTTPReads: allowFullReads` (default `false`). `allowFullReads` applies **only** to public files and can still download the whole object if the server ignores `Range`.
- A synchronous HTTP request can block the worker; enforce a deadline and call `host.terminate()` if a query stalls.

## Private S3 files (experimental)

Private reads expose only read-only aliases under `remote/<alias>`. Real signed URLs and temporary credentials are never registered in DuckDB SQL or settings—the host registers the placeholder prefix `https://duckdb-blood.invalid/` and sends grants over a separate `MessagePort`. Only engines configured with private files load `duckdb-private.worker.js`.

### Option 1: Presigned GET URLs (`presignedFiles`)

Use `presignedFiles` for a single file or arbitrary object keys. A string URL is used as supplied and never renewed. For longer sessions, pass an async provider returning `{ url, expiration }`:

```js
const host = await attach(app, state, {
  extensions: ['parquet'],
  presignedFiles: {
    'sales.parquet': async () => {
      const response = await fetch('/api/sales-link', { cache: 'no-store' })
      if (!response.ok) throw Error('Could not authorize sales data')
      const { url, expiration } = await response.json()
      return { url, expiration: new Date(expiration) }
    }
  }
})
```

Provider contract and validation rules:
- `url` must be a canonical HTTPS URL with a valid host and no userinfo, fragment, or port `0`.
- `expiration` must be a finite JavaScript `Date` in the future. Convert ISO 8601 strings from JSON with `new Date(...)`.
- Renewals must keep the same origin and pathname.
- Internal validation errors inside `web/host/private.mjs` (visible directly only when importing `private.mjs`, not through `openEngine`/`attach`, which catch all non-timeout, non-stopped authentication errors and surface `'Private file authentication failed'`):
  - `'Presigned URL expiration must be a valid Date'`
  - `'Presigned URL expiration must be a finite Date'`
  - `'Presigned URL expiration is not in the future'`
  - `'Presigned URL renewal must keep the same origin and pathname'`

### Option 2: Temporary S3 credentials (`remoteFiles` + `s3`)

Map aliases to exact `s3://bucket/key` URIs in `remoteFiles`, and supply `s3: { region, credentials, endpoint? }`:

```js
const host = await attach(app, state, {
  extensions: ['parquet'],
  remoteFiles: { 'sales.parquet': 's3://my-bucket/dir/sales.parquet' },
  s3: { region: 'us-east-1', credentials: getReaderSession }
})
```

Validation rules:

| Field | Rule |
| --- | --- |
| `s3` object keys | Accepts only `region`, `credentials`, and `endpoint`. `credentials` must be a function. |
| `region` | Max 32 chars, matching `/^(?:[a-z]{2}\|eusc)(?:-[a-z]+)+-[1-9]\d*$/` (lowercase only). Cannot start with `us-iso-`, `us-isob-`, `us-isof-`, or `eu-isoe-`. |
| Bucket | Matches `/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/`. Cannot contain `..`, look like an IPv4 address, start with `xn--`, `sthree-`, or `amzn-s3-demo-`, or end with `-s3alias`, `--ol-s3`, `--x-s3`, or `--table-s3`. |
| Key | Max 1,024 chars. Each segment must match `/^[A-Za-z0-9._~-]+$/` and cannot be `.` or `..` (no globs or percent escapes). Use `presignedFiles` for other keys. |
| Credentials result | `{ accessKeyId, secretAccessKey, sessionToken, expiration }`. Strings must be printable non-whitespace ASCII (`/^[\x21-\x7e]+$/`); `expiration` must be a future finite `Date`. |
| `endpoint` (optional) | Canonical HTTPS origin (trailing slash is accepted and stripped). Path, query, fragment, userinfo, or default port throws `TypeError('Invalid S3 endpoint: expected a secure HTTPS origin')`. |

Addressing and credential rules:
- There is no automatic AWS profile, environment, or instance credential lookup in the browser.
- Default endpoint is `s3.<region>.<domain>` (`amazonaws.com`, `amazonaws.com.cn` for `cn-*`, `amazonaws.eu` for `eusc-*`).
- If **any** configured bucket contains a dot (`.`), all of the engine's S3 objects use path-style addressing.
- An explicit `endpoint` always uses path-style requests. That service receives signed requests and the session token; use credentials issued for that service and keep endpoint selection under application control.

## Size probes, range reads, and CORS

| Mode | Size probe | Range GET requirement |
| --- | --- | --- |
| Temporary S3 credentials | `HEAD` with `Range: bytes=0-` accepting either `206` with full-object `Content-Range` (`bytes 0-(total-1)/total`, optional matching `Content-Length`) or `200` with no `Content-Range` and a positive `Content-Length`. | `206 Partial Content` with exact `Content-Range` and matching length/body. |
| Presigned GET URL | `GET` with `Range: bytes=0-0`, requiring `206`. (Signer only needs to authorize `GET`.) | `206 Partial Content` with exact `Content-Range` and matching length/body. |

- Redirects (`responseURL !== url`), `401`/`403` denials, writes/truncates, and read-write opens are rejected.
- A response that ignores the `Range` header may still transfer the entire object before the worker rejects it. `allowFullReads` does **not** apply to private files.
- Configure bucket CORS for the exact page origin, exposing `Content-Range` (and `Content-Length` as needed), allowing `GET` (and `HEAD` plus SigV4 headers for temporary credentials) and `Range`.
- Query immutable objects or pin a specific object version; size checks cannot detect every in-place overwrite.

For presigned GETs, replace `https://app.example.com` with your app origin in this bucket CORS rule:

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["GET"],
    "AllowedHeaders": ["Range"],
    "ExposeHeaders": ["Content-Range"],
    "MaxAgeSeconds": 300
  }
]
```

For temporary S3 credentials, also allow `HEAD` and the signing headers:

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": [
      "Range",
      "Authorization",
      "x-amz-date",
      "x-amz-content-sha256",
      "x-amz-security-token"
    ],
    "ExposeHeaders": ["Content-Range"],
    "MaxAgeSeconds": 300
  }
]
```

## Renewal, timeouts, and stream invalidation

- The engine checks providers on open and before subsequent statements, prepared execution, and stream reads. A request can outlive its grant. Requests and data transfer may incur charges.
- The host reuses a cached grant while `now < expiresAt && now < refreshAt`, where `refreshAt = expiresAt - min(60_000, (expiresAt - now) / 4)`.
- Concurrent prepare calls share a single flight.
- Preparation and publication are each bounded separately by a `5,000` ms timeout (`PRIVATE_TIMEOUT = 5000`) and run sequentially, so one authentication attempt can take close to `10,000` ms before timing out.
- Provider and publication acknowledgement failures never expose underlying errors or causes. They fail with generic messages: `'Private file authentication failed'` or `'Private file authentication timed out'`.
- A later call can retry after a failure. Queries are never automatically replayed. `ROLLBACK` never triggers authentication.
- When a private grant changes, a new statement starting on **another** connection of the same engine closes streams opened under an earlier grant; their pending and later `next` calls reject with `'DuckDB stream was closed because private file access changed'`. Call `close()` on such a stream and run a new query.
- A new statement issued on the **same** connection as an open stream is rejected with `'Close the active DuckDB stream first'` before authentication or settlement runs; it does not close that stream.

## Security checklist

- Never embed permanent credentials in browser code. Scope IAM to `s3:GetObject` on exact keys (plus KMS as needed).
- Treat presigned URLs as bearer credentials. Keep them out of SQL, logs, telemetry, caches, and builds. Note that browser network and CORS diagnostics may still display URLs.
- Anyone with access to the page can use an active grant until expiry.
- Automated CI never exercises private Amazon S3 credentials/STS automatically. When manually dispatched with `live`, CI exercises public Amazon S3 objects (`duckdb-wasm-test.s3.amazonaws.com` and `hyperparam-public.s3.amazonaws.com`); PR and push runs skip that step.

## Next

- [Browser guide](browser.md)
- [Deployment, CSP, and limits](deployment.md)
- [Errors and troubleshooting](errors.md)
- [Security](../SECURITY.md)
