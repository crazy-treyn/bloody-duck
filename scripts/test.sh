#!/usr/bin/env bash
# Forward optional arguments to blood test, e.g. ./scripts/test.sh -k memory
set -euo pipefail
cd "$(dirname "$0")/.."
exec ./scripts/with-duckdb.sh bash -eu -c '
    python3 scripts/check-abi.py
    blood test --release "$@"
    blood check
    blood lint
' bash "$@"
