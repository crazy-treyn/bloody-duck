#!/usr/bin/env bash
# Compare verified release binaries. Mutate only a temporary copy of sales.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
trap 'rm -rf "$work"' EXIT
cd "$work"
unset BLOOD_DB
mkdir plain
cp -R "$root/pkg/duckdb" "$root/examples/sales" .
echo 'Workspace { toolchain: "0.0.25", members: ["duckdb", "sales", "plain"] }' > workspace.blood
echo 'Package { name: "plain" }' >plain/package.blood
cat >plain/main.blood <<'BLOOD'
namespace plain
pub fn main() -> u8 {
    provide { std.sys.Host } {
        std.sys.Stdio.write_out("Revenue: 750 cents\n") catch { std.sys.IoError { .. } => return 1 }
        0
    }
}
BLOOD

measure() {
    local mode=$1 label=$2 entry=$3
    mkdir "$label"
    DUCKDB_LINK="$mode" "$root/scripts/with-duckdb.sh" bash -euo pipefail -c '
        blood build "$2" --release -o "$1/app"
        cd "$1"
        output=$(HOME="$PWD" ./app)
        [[ $output == "Revenue: 750 cents" ]]
        readelf -Wld app > elf
        if [[ $DUCKDB_LINK == shared ]]; then
            grep -q "NEEDED.*\[libduckdb\.so\]" elf
            stat -c "Shared DuckDB library %s bytes" "$DUCKDB_SHARED_LIBRARY"
        elif grep -Eq "NEEDED|INTERP" elf; then
            echo "Unexpected dynamic dependencies in $1" >&2
            exit 1
        fi
        stat -c "$1 executable %s bytes" app
        size=$(gzip -nc app | wc -c)
        echo "$1 gzip transfer size $size bytes"
    ' bash "$label" "$entry"
}
measure static print-only plain.main
measure static static-sales sales.main
measure shared shared-sales sales.main
python3 - "$root/examples/sales/main.blood" <<'PY'
from pathlib import Path
import sys

source = Path(sys.argv[1]).read_text()
checks = """    if conn.scalar_i64("SELECT json_array_length('[1,2,3]')::BIGINT")? != 3 {
        fail duckdb.Error { code: -1, message: "JSON check failed" }
    }
    let _ = conn.exec("COPY (SELECT 42::BIGINT AS x) TO 'data.parquet' (FORMAT PARQUET)")?
    if conn.scalar_i64("SELECT x FROM read_parquet('data.parquet')")? != 42 {
        fail duckdb.Error { code: -1, message: "Parquet check failed" }
    }
"""
marker = '    let _ = conn.exec("CREATE TABLE '
if source.count(marker) != 1:
    raise SystemExit(f"Cannot locate {marker!r} in sales example")
Path("sales/main.blood").write_text(source.replace(marker, checks + marker))
PY
measure static static-sales-verified sales.main
