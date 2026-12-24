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
echo 'Workspace { toolchain: "0.0.22", members: ["duckdb", "sales", "plain"] }' > workspace.blood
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
measure static static-core sales.main
measure shared shared-core sales.main
for features in json parquet json-parquet; do
    python3 - "$root/examples/sales/main.blood" "$features" <<'PY'
from pathlib import Path
import sys

source = Path(sys.argv[1]).read_text()
features = sys.argv[2].split("-")
setup = "".join(f"    duckdb.enable_{ext}()?\n" for ext in features)
checks = ""
if "json" in features:
    checks += """    if conn.scalar_i64("SELECT json_array_length('[1,2,3]')::BIGINT")? != 3 {
        fail duckdb.Error { code: -1, message: "JSON check failed" }
    }
"""
if "parquet" in features:
    checks += """    let _ = conn.exec("COPY (SELECT 42::BIGINT AS x) TO 'data.parquet' (FORMAT PARQUET)")?
    if conn.scalar_i64("SELECT x FROM read_parquet('data.parquet')")? != 42 {
        fail duckdb.Error { code: -1, message: "Parquet check failed" }
    }
"""
for marker, text in [("    let db =", setup), ('    let _ = conn.exec("CREATE TABLE ', checks)]:
    if source.count(marker) != 1:
        raise SystemExit(f"Cannot locate {marker!r} in sales example")
    source = source.replace(marker, text + marker)
Path("sales/main.blood").write_text(source)
PY
    measure static "static-$features" sales.main
done
