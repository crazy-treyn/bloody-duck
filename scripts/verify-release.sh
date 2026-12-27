#!/usr/bin/env bash
# Build twice, test the extracted source independently, then keep the verified pair.
set -euo pipefail
if (( $# )); then echo "Usage: $0" >&2; exit 2; fi
root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"
if [[ -n ${DUCKDB_TSAN_LIBRARY:-} ]]; then
    DUCKDB_TSAN_LIBRARY=$(realpath -e -- "$DUCKDB_TSAN_LIBRARY")
fi
TMPDIR=$(cd "${TMPDIR:-/tmp}" && pwd -P)
if [[ $TMPDIR == "$root" || $TMPDIR == "$root"/* ]]; then TMPDIR=/tmp; fi
export TMPDIR
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
trap 'rm -rf "$work"' EXIT
trap 'echo "Release verification failed at line $LINENO" >&2' ERR

unset BLOOD_DB BLOOD_DAEMON BLOOD_TEST_VM DUCKDB_LINK
export BLOOD_NO_VERDICT_CACHE=1 BLOOD_OBJ_CACHE="$work/objects"
samples=${DUCKDB_COMPILE_SAMPLES:-5}
if [[ ! $samples =~ ^[1-9][0-9]*$ ]]; then
    echo 'DUCKDB_COMPILE_SAMPLES must be a positive integer' >&2
    exit 2
fi
if [[ -z ${DUCKDB_TEST_ISOLATED:-} ]]; then
    if command -v bwrap >/dev/null; then DUCKDB_TEST_ISOLATED=1; else DUCKDB_TEST_ISOLATED=0; fi
fi
if [[ ! $DUCKDB_TEST_ISOLATED =~ ^[01]$ ]]; then
    echo 'DUCKDB_TEST_ISOLATED must be 0 or 1' >&2
    exit 2
fi
export DUCKDB_TEST_ISOLATED

echo 'Checking reproducible source packaging'
archive=$(./scripts/package-release.py "$work/first")
name=${archive##*/}
(cd "$work/first" && sha256sum --check "$name.sha256")
tar -xzf "$archive" -C "$work"
cd "$work/${name%.tar.gz}"
second=$(./scripts/package-release.py "$work/second")
cmp "$archive" "$second"
cmp "$archive.sha256" "$second.sha256"
python3 tests/native_bundle.py
version=$(blood --version)
echo "$version"
if [[ $version != 'blood 0.0.24 '* ]]; then
    echo 'The release requires Blood 0.0.24' >&2
    exit 1
fi
blood pkg fetch

# Insist that every selected test ran, with the same coverage in every lane.
expected=
suite() {
    echo "Running $*"
    "$@" 2>&1 | tee "$work/suite.log"
    local count
    count=$(sed -nE 's/^ok listed=0 picked=([1-9][0-9]*) executed=\1 passed=\1 failed=0 skipped=0 refused=0$/\1/p' "$work/suite.log")
    if [[ ! $count =~ ^[1-9][0-9]*$ || $count != "${expected:-$count}" ]]; then
        echo 'Missing or inconsistent Blood test results' >&2
        exit 1
    fi
    expected=$count
}
for mode in static shared; do
    suite env DUCKDB_LINK="$mode" ./scripts/test.sh
done
suite env DUCKDB_LINK=shared ASAN_OPTIONS=detect_leaks=1:halt_on_error=1 ./scripts/with-duckdb.sh blood test --asan
suite env DUCKDB_LINK=shared UBSAN_OPTIONS=halt_on_error=1 ./scripts/with-duckdb.sh blood test --ubsan
# The stock library has no TSan annotations for synchronization between its
# Parquet workers. Check intercepted calls from instrumented modules only.
echo 'TSan checks the client. The prebuilt DuckDB library is uninstrumented.'
suite env DUCKDB_LINK=shared TSAN_OPTIONS=ignore_noninstrumented_modules=1:halt_on_error=1 \
    ./scripts/with-duckdb.sh blood test --tsan
if [[ -n ${DUCKDB_TSAN_LIBRARY:-} ]]; then
    suite ./scripts/test-engine-tsan.sh "$DUCKDB_TSAN_LIBRARY"
fi
for flag in --guard --guard=underflow; do
    suite env DUCKDB_LINK=shared ./scripts/with-duckdb.sh blood test "$flag"
done

echo 'Testing the native bridge, library cache, ownership and external packages'
./scripts/test-native.sh
DUCKDB_LINK=shared ./scripts/test-native.sh
./scripts/test-native.sh --sanitize
./scripts/test-cache.sh
./scripts/test-ownership.sh
echo "External consumer filesystem isolation enabled = $DUCKDB_TEST_ISOLATED"
./scripts/test-consumer.sh
DUCKDB_LIB_DIR="$(./scripts/install-duckdb.sh --print-dir)" python3 tests/installation.py
./scripts/test-docs.sh
./research/probe/run.sh

echo 'Measuring binary sizes, checked workloads and build times'
./scripts/measure-size.sh
./bench/run.sh
./bench/workloads.sh
./bench/streaming.py
./bench/compile.py --samples "$samples"

cd "$root"
current=$(./scripts/package-release.py "$work/current")
if ! cmp "$archive" "$current"; then
    echo 'Sources changed during verification. Run the verifier again.' >&2
    exit 1
fi
if [[ -L build ]]; then echo 'Refusing a symlink as the build directory' >&2; exit 1; fi
mkdir -p build
mv -fT "$archive" "build/$name"
mv -fT "$archive.sha256" "build/$name.sha256"
echo "Verified build/$name ($expected Blood tests per mode)"
cat "build/$name.sha256"
