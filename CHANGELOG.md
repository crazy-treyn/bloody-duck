# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Nothing has been released yet. Version 0.1.0 is unreleased: there is no release tag, GitHub Release or published native bundle.

### Added

- Native DuckDB 2.0.1 engine embedded in executables for Linux x86-64, macOS arm64 and Windows x64.
- `duckdb.arrow` and `duckdb.sql` adapters.
- Browser Wasm engine with Arrow results, plus bundled JSON and Parquet extensions.
- Public HTTPS and S3 reads.
- Experimental private S3 reads through presigned GET links and temporary credentials.
- Grant renewal for private files.
- Streams closed when a private grant changes.
