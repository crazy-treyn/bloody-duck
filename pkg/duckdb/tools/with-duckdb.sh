#!/usr/bin/env bash
# Run a command in the caller's cwd with the pinned DuckDB libraries.
set -euo pipefail
if (( $# == 0 )); then
    echo "Usage: $0 COMMAND [ARGS...]" >&2
    exit 2
fi
if [[ $(uname -s) == Darwin ]]; then
    exec python3 "$(dirname "$0")/with-duckdb.py" "$@"
fi
if [[ $(uname -sm) != 'Linux x86_64' ]] || ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
    echo 'The pinned DuckDB build requires Linux x86-64 with glibc.' >&2
    exit 1
fi

version=v2.0.1
mode=${DUCKDB_LINK:-static}
case "$mode" in
shared)
    digest=e25502612fed533a243b61f23a2a574daad030e7e88906222a5f0ab30d06769e
    extract=(libduckdb.so)
    ;;
static)
    digest=2d5655fd5948dfb0cd16df5fc8f7cdf0b37948374cf0629af995cf4a5e3a4c82
    extract=(libduckdb_static.a libcore_functions_extension.a libparquet_extension.a libjson_extension.a)
    ;;
*) echo "DUCKDB_LINK must be static or shared" >&2; exit 2 ;;
esac
asset="duckdb-${mode}-libs-linux-amd64.tar.gz"
files=(libduckdb_static.a libcore_functions_extension.a libparquet_extension.a libjson_extension.a)
if [[ $mode == shared ]]; then files+=(libduckdb.so); fi
base="${XDG_CACHE_HOME:-$HOME/.cache}/duckdb-blood"
cache="$base/$version"
if [[ -L "$base" || -L "$cache" || -L "$cache/$mode.lock" ]]; then
    echo 'DuckDB cache directories and locks cannot be symlinks' >&2
    exit 1
fi
mkdir -p -m 700 "$cache"
cache=$(cd "$cache" && pwd -P)
if [[ ! -O $cache || $cache == *:* || $cache == *$'\n'* ]]; then
    echo 'Use an owned cache directory without colons or newlines' >&2
    exit 1
fi
archive="$cache/$asset"
libs="$cache/$mode-$digest"
receipt="$libs.receipt"

verify_archive() {
    (cd "$1" && printf '%s  %s\n' "$digest" "$asset" | sha256sum --check --status)
}

# The local cache is trusted like the compiler cache. After a verified install,
# detect replacement or modification (even with a restored mtime) cheaply. Never
# put extra files or symlinks on the dynamic loader's search path.
fingerprint() (
    cd "$libs" || exit 1
    shopt -s nullglob dotglob
    local found=(*)
    (( ${#found[@]} == ${#files[@]} )) || exit 1
    for file in "${files[@]}" "$archive"; do
        [[ -O "$file" && -f "$file" && ! -L "$file" ]] || exit 1
    done
    LC_ALL=C TZ=UTC stat -c '%d %i %s %f %z' "${files[@]}" "$archive"
)

# Serialize installers, then release the lock before invoking the compiler.
(
    umask 077
    cd "$cache"
    chmod 700 .
    flock -x 9
    if [[ -d $libs && ! -L $libs && -f $receipt && ! -L $receipt ]] &&
        current=$(fingerprint) && [[ $current == "$(<"$receipt")" ]]; then
        exit 0
    fi

    stage=$(mktemp -d "$cache/install.XXXXXXXX")
    trap 'rm -rf "$stage"' EXIT
    if [[ ! -f "$archive" || -L "$archive" ]] || ! verify_archive "$cache"; then
        curl -fsSL --retry 3 "https://github.com/duckdb/duckdb/releases/download/$version/$asset" -o "$stage/$asset"
        if ! verify_archive "$stage"; then
            echo "DuckDB $version checksum mismatch" >&2
            exit 1
        fi
        mv -fT "$stage/$asset" "$archive"
    fi
    mkdir "$stage/lib"
    tar -xzf "$archive" -C "$stage/lib" "${extract[@]}"
    if [[ $mode == shared ]]; then
        # This .so supplies both core and extension symbols. Keep Blood's
        # package manifest and response file identical for both modes.
        printf 'INPUT(-lduckdb)\n' > "$stage/lib/libduckdb_static.a"
        for ext in core_functions parquet json; do
            ar rcs "$stage/lib/lib${ext}_extension.a"
        done
    fi
    if [[ -e $libs || -L $libs ]]; then mv -T "$libs" "$stage/old"; fi
    mv -T "$stage/lib" "$libs"
    fingerprint > "$stage/receipt"
    mv -fT "$stage/receipt" "$receipt"
) 9>> "$cache/$mode.lock"

if [[ $mode == shared ]]; then
    # The shared wrapper sets a loader path only for Blood's temporary test
    # executables. Ensure the compiler driver also handles direct-link builds.
    export BLOOD_DIRECT_LD=0
    export LD_LIBRARY_PATH="$libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    export DUCKDB_SHARED_LIBRARY="$libs/libduckdb.so"
else
    unset DUCKDB_SHARED_LIBRARY
fi
export BLOOD_CC="$(cd "$(dirname "$0")" && pwd -P)/${mode}-clang"
export LIBRARY_PATH="$libs${LIBRARY_PATH:+:$LIBRARY_PATH}"
exec "$@"
