#!/usr/bin/env bash
# Run the C bridge against the pinned engine. --sanitize instruments the C
# helpers and tests. The prebuilt DuckDB shared library remains uninstrumented.
set -euo pipefail
cd "$(dirname "$0")/.."
flags=(-std=c11 -Wall -Wextra -Werror -ffunction-sections -Wl,--gc-sections)
case "$#" in
    0) flags+=(-O2) ;;
    1)
        if [[ $1 != --sanitize ]]; then echo "Usage: $0 [--sanitize]" >&2; exit 2; fi
        export DUCKDB_LINK=shared
        flags+=(-O1 -g -fno-omit-frame-pointer -fsanitize=address,undefined -fno-sanitize-recover=all)
        export ASAN_OPTIONS="${ASAN_OPTIONS:+$ASAN_OPTIONS:}detect_leaks=1:halt_on_error=1"
        ;;
    *) echo "Usage: $0 [--sanitize]" >&2; exit 2 ;;
esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

for test in vector_views arrow_layout; do
    clang "${flags[@]}" "tests/$test.c" -o "$work/$test"
    "$work/$test"
done

./scripts/with-duckdb.sh bash -eu -c '
    work=$1
    shift
    for test in native_stress control bulk; do
        "$BLOOD_CC" "$@" -pthread "tests/$test.c" \
            -lcore_functions_extension -licu_extension -ljson_extension -lparquet_extension \
            -lduckdb_loadable_extensions -lduckdb_httplib -lduckdb_static -lstdc++ -ldl -lm -o "$work/$test"
        readelf -Wld "$work/$test" > "$work/elf"
        if [[ ${DUCKDB_LINK:-static} == shared ]]; then
            grep -q "NEEDED.*\\[libduckdb\\.so\\]" "$work/elf"
        elif grep -Eq "NEEDED|INTERP" "$work/elf"; then
            echo "Unexpected dynamic dependencies in the static $test binary" >&2
            exit 1
        fi
        (cd "$work"; HOME="$PWD" timeout 60s "./$test")
    done
' bash "$work" "${flags[@]}"
echo "Native bridge tests passed (${DUCKDB_LINK:-static}${1:+, ASan + UBSan})"
