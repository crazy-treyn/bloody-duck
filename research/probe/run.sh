#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
exec env DUCKDB_LINK=static ../../scripts/with-duckdb.sh bash -eu -c '
work=$(mktemp -d)
trap "rm -rf \"\$work\"" EXIT
"$BLOOD_CC" -std=c11 -pthread -Wall -Wextra -O3 -I../../pkg/duckdb/src/duckdb reference.c -lduckdb_static -lcore_functions_extension -lstdc++ -ldl -lm -o "$work/reference"
"$work/reference"
blood --version
blood --db "$work/store" test --release
blood --db "$work/store" check
blood --db "$work/store" lint
blood --db "$work/store" build duckprobe.main -o "$work/duckprobe"
readelf -lW "$work/duckprobe" > "$work/segments"
readelf -dW "$work/duckprobe" > "$work/dynamic"
if grep -Eq "INTERP|NEEDED" "$work/segments" "$work/dynamic"; then
    echo "Unexpected dynamic linkage" >&2
    exit 1
fi
"$work/duckprobe"
echo "Static Blood probe passed ($(stat -c %s "$work/duckprobe") bytes)"
'
