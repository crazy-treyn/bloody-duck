#!/usr/bin/env bash
# Exercise package fetching and Blood's stricter external C source checks.
set -euo pipefail
case "${DUCKDB_LINK:-}" in
    "") modes=(static shared) ;;
    static|shared) modes=("$DUCKDB_LINK") ;;
    *) echo "DUCKDB_LINK must be static or shared" >&2; exit 2 ;;
esac
root=$(cd "$(dirname "$0")/.." && pwd -P)
# Keep the consumer outside this workspace. Blood 0.0.22 refuses whitespace
# and percent escapes in local Git URLs.
tmp=$(cd "${TMPDIR:-/tmp}" && pwd -P)
if [[ ! $tmp =~ ^/[a-zA-Z0-9._/-]+$ || $tmp == "$root" || $tmp == "$root"/* ]]; then
    tmp=/tmp
fi
work=$(mktemp -d "$tmp/duckdb-blood-consumer.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
repo="$work/snapshot"
app="$work/app"
mkdir "$repo" "$app"

# No tracking assumptions. Include new files, exclude compiler state and Git data.
tar -C "$root" --exclude=.git --exclude=.blood -cf - \
    workspace.blood package.lock pkg examples bench | tar -xf - -C "$repo"
# Never inherit a caller's Git index or repository, even from a pre-commit hook.
while IFS= read -r key; do unset "$key"; done < <(git rev-parse --local-env-vars)
git init -q --object-format=sha1 --template= "$repo"
git -C "$repo" -c core.hooksPath=/dev/null add -f -- .
git -C "$repo" -c user.name=fixture -c user.email=fixture@example.invalid \
    -c core.hooksPath=/dev/null -c commit.gpgsign=false commit -qm 'Local consumer test'
rev=$(git -C "$repo" rev-parse HEAD)

cd "$app"
cp "$root/tests/consumer/main.blood" .
python3 - "$root/tests/consumer/package.blood.in" "$repo" "$rev" <<'PY'
from pathlib import Path
import sys
template, repo, rev = sys.argv[1:]
Path("package.blood").write_text(Path(template).read_text().replace("@URL@", Path(repo).as_uri()).replace("@REV@", rev))
PY
# Only this throwaway repository needs local Git transitive dependency resolution.
unset BLOOD_DB
export BLOOD_PKG_CACHE="$work/pkgs"
BLOOD_PKG_ALLOW_LOCAL=1 blood pkg lock
python3 - "$repo/package.lock" <<'PY'
from pathlib import Path
import re, sys
# The consumer must resolve the same Blood dependencies as this checkout.
def pins(path):
    result = {}
    for block in re.findall(r'LockedDep\s*\{([^}]*)\}', Path(path).read_text()):
        dep = dict(re.findall(r'(\w+): "([^"]+)"', block))
        result[dep["name"]] = tuple(dep[key] for key in ("url", "commit", "path", "hash"))
    return result
expected = pins(sys.argv[1])
if not expected or not expected.items() <= pins("package.lock").items():
    raise SystemExit("External consumer and workspace have different dependency pins")
PY
blood pkg fetch --offline
blood check
blood lint
for mode in "${modes[@]}"; do
    out="$app/$mode"
    mkdir "$out"
    DUCKDB_LINK="$mode" "$root/scripts/with-duckdb.sh" bash -euc '
        blood build consumer.main --release -o "$1/consumer"
        if [[ $DUCKDB_LINK == shared ]]; then
            cp "$DUCKDB_SHARED_LIBRARY" "$1/libduckdb.so"
        fi
    ' bash "$out"
    (
        cd "$out"
        readelf -Wld consumer > elf
        if [[ $mode == shared ]]; then
            grep -q 'NEEDED.*\[libduckdb\.so\]' elf
            LD_LIBRARY_PATH="$out" ./consumer
        elif grep -Eq 'NEEDED|INTERP' elf; then
            echo "Unexpected dynamic dependencies" >&2
            exit 1
        else
            env -u LD_LIBRARY_PATH ./consumer
            if [[ ${DUCKDB_TEST_ISOLATED:-0} == 1 ]]; then
                # Only the executable, scratch space and kernel devices are
                # mounted. No installed DuckDB, extensions, system libs or network.
                bwrap --unshare-all --die-with-parent --ro-bind "$out/consumer" /app \
                    --dir /tmp --dir /home --dir /data --chdir /data --clearenv \
                    --setenv HOME /home --setenv TMPDIR /tmp --dev /dev --proc /proc -- /app
                echo "Isolated static consumer passed"
            fi
        fi
        echo "External consumer passed ($mode)"
    )
done
