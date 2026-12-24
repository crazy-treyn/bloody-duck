#!/usr/bin/env bash
# Keep the checkout command identical to the helper that ships in the package.
set -euo pipefail
exec "$(dirname "$0")/../pkg/duckdb/tools/with-duckdb.sh" "$@"
