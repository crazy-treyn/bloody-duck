#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

blood --version
clang --version | sed -n '1p'
DUCKDB_LINK=static ./scripts/with-duckdb.sh blood build duckbench.workloads.main --release --opt 3 -o "$work/driver"
readelf -Wld "$work/driver" > "$work/driver.elf"
if grep -Eq 'NEEDED|INTERP' "$work/driver.elf"; then
    echo "Unexpected dynamic dependencies in workload benchmark" >&2
    exit 1
fi
"$work/driver" > "$work/results"
python3 - "$work/results" <<'PY'
from math import ceil
from pathlib import Path
from statistics import median
import sys

cases = {
    "prepare": ("Lookup, prepare each time", 64),
    "reuse": ("Lookup, reuse statement", 64),
    "group1": ("Insert, 1 row per call", 256),
    "group64": ("Insert, 64 rows per call", 256),
    "columns": ("Insert, column batch", 256),
    "mixed": ("Insert, mixed Arrow batch", 8192),
    "append": ("Insert, Arrow slice", 1000000),
    "cursor": ("Read, cursor", 100000),
    "arrow": ("Read, owned Arrow", 100000),
    "views": ("Read, borrowed Arrow", 100000),
    "rows": ("Read, owned rows", 100000),
}
samples = {key: [] for key in cases}
for line in Path(sys.argv[1]).read_text().splitlines():
    label, elapsed = line.split()
    if label not in cases or int(elapsed) <= 0:
        raise SystemExit(f"Invalid measurement {line!r}")
    samples[label].append(int(elapsed))

print("DuckDB 2.0.1, one thread, 3 warmups and 24 measured samples per path")
print(f"{'Workload':28} {'rows/sample':>12} {'p50 ms':>11} {'p95 ms':>11} {'p50 rows/s':>14}")
for key, (name, count) in cases.items():
    times = sorted(samples[key])
    if len(times) != 24:
        raise SystemExit(f"Expected 24 samples for {name}, got {len(times)}")
    p50 = median(times)
    p95 = times[ceil(.95 * len(times)) - 1]
    print(f"{name:28} {count:12,d} {p50 / 1e6:11.3f} {p95 / 1e6:11.3f} {count * 1e9 / p50:14,.0f}")
PY
