# Security

## Supported versions

No version of duckdb-blood has been released. There are no supported release versions, and no prebuilt native bundles are published. Security fixes are made on `master` only.

## Report a vulnerability

Report vulnerabilities privately through GitHub's [private vulnerability reporting](https://github.com/crazy-treyn/duckdb-blood/security/advisories/new). Do not open a public issue, discussion or pull request for a vulnerability.

Include the affected revision, impact, reproduction steps and relevant configuration. Never paste presigned URLs, access keys, session tokens or private data into issues, pull requests, discussions or other public reports.

## Security model

- SQL passed to the native or browser engine must be trusted. The engine can read files within its configured scope and is not a sandbox for untrusted SQL. See the [known limits and security](README.md#known-limits-and-security) section.
- The browser host disables persistent storage, external access except explicit paths, unsigned extensions, automatic extension loading and community extensions. These controls do not make arbitrary SQL safe. See [deploy](web/README.md#deploy).
- Browser applications must never embed permanent credentials. Use short-lived presigned GET URLs or temporary credential providers from the application's authenticated backend, scope IAM to the exact keys and keep signed URLs and credentials out of SQL, logs, telemetry, caches and builds. See [read a private S3 object](web/README.md#read-a-private-s3-object-experimental).
- Treat presigned URLs as bearer credentials. Private S3 reads are experimental.
