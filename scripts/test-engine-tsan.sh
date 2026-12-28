#!/usr/bin/env bash
# Additional full-stack race check using a trusted, locally instrumented DuckDB.
set -euo pipefail
if [[ $# != 1 || ! -f $1 ]]; then
    echo "Usage: $0 /absolute/path/to/instrumented/libduckdb.so" >&2
    exit 2
fi
lib=$(realpath -- "$1")
cd "$(dirname "$0")/.."
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
trap 'rm -rf "$work"' EXIT
readelf --dyn-syms -W "$lib" >"$work/symbols"
if ! grep -q 'UND __tsan_func_entry' "$work/symbols"; then
    echo 'Expected a ThreadSanitizer-instrumented libduckdb.so' >&2
    exit 1
fi
mkdir "$work/lib"
ln -s "$lib" "$work/lib/libduckdb.so"
printf 'INPUT(-lduckdb)\n' >"$work/lib/libduckdb_static.a"
for extension in core_functions icu json parquet; do
    ar rcs "$work/lib/lib${extension}_extension.a"
done
for capability in duckdb_loadable_extensions duckdb_httplib; do
    ar rcs "$work/lib/lib${capability}.a"
done
export BLOOD_DIRECT_LD=0 LIBRARY_PATH="$work/lib" LD_LIBRARY_PATH="$work/lib" BLOOD_CC="$PWD/scripts/shared-clang"
export BLOOD_NO_VERDICT_CACHE=1 BLOOD_OBJ_CACHE="$work/objects" TSAN_OPTIONS=halt_on_error=1
unset BLOOD_TEST_VM BLOOD_DB
echo "Running TSan with instrumented DuckDB at $lib"
for test in native_stress control bulk; do
    "$BLOOD_CC" -std=c11 -O1 -g -pthread -fsanitize=thread -fno-omit-frame-pointer \
        "tests/$test.c" -lcore_functions_extension -licu_extension -ljson_extension -lparquet_extension \
        -lduckdb_loadable_extensions -lduckdb_httplib -lduckdb_static -lstdc++ -ldl -lm -o "$work/$test"
    LD_TRACE_LOADED_OBJECTS=1 "$work/$test" >"$work/loaded"
    grep -Fq "libduckdb.so => $work/lib/libduckdb.so " "$work/loaded"
    (cd "$work"; HOME="$PWD" timeout 180s "./$test")
done
blood --db "$work/db" test --tsan
