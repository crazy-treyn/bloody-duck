#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

DUCKDB_LINK=static ./scripts/with-duckdb.sh bash -eu -c '
    blood --version
    clang --version | head -n 1
    blood build duckbench.main --release --opt 3 -o "$1/driver"
    "$BLOOD_CC" -O3 -Wall -Wextra -std=c11 -pthread -Ipkg/duckdb/src/duckdb bench/native.c \
        -lduckdb_static -lcore_functions_extension -lstdc++ -ldl -lm -o "$1/direct"
' bash "$work"

for binary in direct driver; do
    readelf -Wld "$work/$binary" > "$work/$binary.elf"
    if grep -Eq 'NEEDED|INTERP' "$work/$binary.elf"; then
        echo "Unexpected dynamic dependencies in $binary" >&2
        exit 1
    fi
done

# Balance run order and keep setup, report generation, and printing out of the samples.
for binary in direct driver driver direct; do
    "$work/$binary" >> "$work/$binary.ns"
done
python3 - "$work" <<'PY'
import math
import pathlib
import statistics
import sys

def summarize(label, stem):
    samples = sorted(map(int, (pathlib.Path(sys.argv[1]) / (stem + ".ns")).read_text().splitlines()))
    if len(samples) != 50 or samples[0] <= 0:
        raise SystemExit("Invalid benchmark sample set")
    median = statistics.median(samples)
    p95 = samples[math.ceil(.95 * len(samples)) - 1]
    print(f"{label:15} {median / 1e6:10.3f} {p95 / 1e6:10.3f} {1e9 / median:10.1f}")
    return median

print("DuckDB 2.0.1, one thread, 1,000,000 rows, checksum 499999500000, 50 measured scans per path")
print("                  p50 (ms)   p95 (ms)    Mrows/s")
direct = summarize("Direct C", "direct")
driver = summarize("Blood cursor", "driver")
print(f"Blood / direct C median elapsed time = {driver / direct:.3f}x")
PY
