#!/usr/bin/env bash
# Fast Linux checks for pull requests. The full release verifier also runs
# sanitizers, filesystem isolation, performance and build-time measurements.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
unset BLOOD_DB BLOOD_DAEMON BLOOD_TEST_VM DUCKDB_LINK
export BLOOD_NO_VERDICT_CACHE=1 DUCKDB_TEST_ISOLATED=0

./scripts/package-release.py "$work"
python3 tests/native_bundle.py

# The native builder fetches locked packages, runs the static suite and
# inspects and executes the binary. test.sh also checks the ABI and lints.
python3 scripts/build-native.py 2>&1 | tee "$work/static.log"
DUCKDB_LINK=shared ./scripts/test.sh 2>&1 | tee "$work/shared.log"
passed_count() {
    sed -nE 's/^ok listed=0 picked=([1-9][0-9]*) executed=\1 passed=\1 failed=0 skipped=0 refused=0$/\1/p' "$1"
}
static=$(passed_count "$work/static.log")
shared=$(passed_count "$work/shared.log")
if [[ ! $static =~ ^[1-9][0-9]*$ || $static != "$shared" ]]; then
    echo 'Expected the same nonempty suite in both modes with no skips or refusals' >&2
    exit 1
fi

./scripts/test-native.sh
DUCKDB_LINK=shared ./scripts/test-native.sh
./scripts/test-cache.sh
./scripts/test-ownership.sh
./scripts/test-consumer.sh
./scripts/test-docs.sh
DUCKDB_LIB_DIR="$(./scripts/install-duckdb.sh --print-dir)" python3 tests/installation.py
