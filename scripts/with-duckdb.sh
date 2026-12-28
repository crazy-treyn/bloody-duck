#!/usr/bin/env bash
# Run a command in the caller's cwd with the pinned DuckDB libraries, or
# print their verified absolute directory for the project installer.
set -euo pipefail
if (( $# == 0 )) || [[ $1 == --lib-dir && $# != 1 ]]; then
    echo "Usage: $0 --lib-dir | COMMAND [ARGS...]" >&2
    exit 2
fi

version=v2.0.1
mode=${DUCKDB_LINK:-static}
host=$(uname -sm)
files=(libduckdb_static.a libcore_functions_extension.a libicu_extension.a libparquet_extension.a libjson_extension.a libduckdb_loadable_extensions.a libduckdb_httplib.a)
case "$host" in
'Darwin arm64')
    if [[ $mode != static ]]; then
        echo 'Only static DuckDB linking is supported on macOS.' >&2
        exit 2
    fi
    digest=adaada35202db67d010b06277320aa700f1313d9997b549a948349c9fd749a41
    asset=duckdb-static-libs-osx-arm64.tar.gz
    # Include the archive-layout generation so existing 4- or 6-library macOS
    # caches cleanly extract the 7-library layout without manual intervention.
    name="static-osx-arm64-v2-$digest"
    base="${XDG_CACHE_HOME:-$HOME/Library/Caches}/bloody-duck"
    # Link the DuckDB archives statically alongside Apple's dynamic system libraries.
    compiler=shared-clang
    ;;
'Linux x86_64')
    if ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
        echo 'The pinned DuckDB build requires Linux x86-64 with glibc.' >&2
        exit 1
    fi
    case "$mode" in
    shared)
        digest=e25502612fed533a243b61f23a2a574daad030e7e88906222a5f0ab30d06769e
        extract=(libduckdb.so)
        files+=(libduckdb.so)
        ;;
    static)
        digest=2d5655fd5948dfb0cd16df5fc8f7cdf0b37948374cf0629af995cf4a5e3a4c82
        extract=("${files[@]}")
        ;;
    *) echo 'DUCKDB_LINK must be static or shared' >&2; exit 2 ;;
    esac
    asset="duckdb-${mode}-libs-linux-amd64.tar.gz"
    name="$mode-$digest"
    base="${XDG_CACHE_HOME:-$HOME/.cache}/bloody-duck"
    compiler="${mode}-clang"
    ;;
*) echo 'Expected Apple Silicon macOS or Linux x86-64 with glibc.' >&2; exit 1 ;;
esac

cache="$base/$version"
if [[ -L "$base" || -L "$cache" || -L "$cache/$mode.lock" ]]; then
    echo 'DuckDB cache directories and locks cannot be symlinks' >&2
    exit 1
fi
mkdir -p -m 700 "$cache"
cache=$(CDPATH= cd "$cache" && pwd -P)
if [[ ! -O $cache || $cache == *:* || $cache == *$'\n'* ]]; then
    echo 'Use an owned cache directory without colons or newlines' >&2
    exit 1
fi
libs="$cache/$name"

download() {
    curl --disable -fsSL --retry 3 --proto '=https' \
        "https://github.com/duckdb/duckdb/releases/download/$version/$asset" -o "$1/$asset"
}

# Never put extra files or symlinks on a compiler or loader search path.
check_files() {
    unset GLOBIGNORE
    shopt -s nullglob dotglob
    local found=(*)
    (( ${#found[@]} == ${#files[@]} )) || return 1
    for file in "${files[@]}"; do
        [[ -O $file && -f $file && ! -L $file ]] || return 1
    done
}

verify_macos() (
    [[ -d $1 && ! -L $1 ]] && cd "$1" && check_files || exit 1
    shasum -a 256 --check --status <<'PINS'
f2a263301f663ce554fae98f68692f23e6569d505ac801f3b613ad0ac93c3ced  libduckdb_static.a
04afa455403f58b47049305d214b67f09c7ef6f8f1df31e0444b831d35b08c00  libcore_functions_extension.a
397b2e800a5198a5569b584ca261460785eebe81adb984e37a794d0f8b6efdb3  libicu_extension.a
012af7566f8768a7653eb1271fb3b0bbbec43b5d8817f2d711ed6788b32e6d36  libjson_extension.a
865d22fd26f135cd18d2c80796a58b41d64d1d268bd5010f632976eb708ddfbe  libparquet_extension.a
988a6e5e96d96f56bba1e85ad388923b0154fae787efd090aa705ab439f90d9c  libduckdb_loadable_extensions.a
bac4c1d48df70146b33f99d889e6719b6f61c89d43851e246ef7ae798c96add8  libduckdb_httplib.a
PINS
)

install_macos() (
    umask 077
    cd "$cache"
    chmod 700 .
    if [[ ! -e $libs && ! -L $libs ]]; then
        stage=$(mktemp -d "$cache/install.XXXXXXXX")
        trap 'rm -rf "$stage"' EXIT
        download "$stage"
        if ! (cd "$stage" && printf '%s  %s\n' "$digest" "$asset" | shasum -a 256 --check --status); then
            echo "DuckDB $version checksum mismatch" >&2
            exit 1
        fi
        mkdir "$stage/$name"
        tar -xzf "$stage/$asset" -C "$stage/$name" "${files[@]}"
        if ! verify_macos "$stage/$name"; then
            echo "Missing or incorrect libraries in $asset" >&2
            exit 1
        fi
        # Move into the parent so a concurrent installer cannot cause nesting.
        # If its complete directory won the race, verify that copy below.
        if mv -n "$stage/$name" "$cache/" && [[ ! -e $stage/$name ]]; then
            exit 0
        fi
    fi
    if ! verify_macos "$libs"; then
        echo "Unexpected files or invalid checksum in $libs. Move it aside and retry." >&2
        exit 1
    fi
)

verify_archive() {
    (cd "$1" && printf '%s  %s\n' "$digest" "$asset" | sha256sum --check --status)
}

# The local Linux cache is trusted like the compiler cache. After a verified
# install detect replacement or modification even with a restored mtime.
fingerprint() (
    cd "$libs" && check_files || exit 1
    [[ -O $archive && -f $archive && ! -L $archive ]] || exit 1
    LC_ALL=C TZ=UTC stat -c '%d %i %s %f %z' "${files[@]}" "$archive"
)

# Serialize Linux installers, then release the lock before invoking the compiler.
install_linux() (
    umask 077
    cd "$cache"
    chmod 700 .
    flock -x 9
    archive="$cache/$asset"
    receipt="$libs.receipt"
    if [[ -d $libs && ! -L $libs && -f $receipt && ! -L $receipt ]] &&
        current=$(fingerprint) && [[ $current == "$(<"$receipt")" ]]; then
        exit 0
    fi

    stage=$(mktemp -d "$cache/install.XXXXXXXX")
    trap 'rm -rf "$stage"' EXIT
    if [[ ! -f "$archive" || -L "$archive" ]] || ! verify_archive "$cache"; then
        download "$stage"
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
        for ext in core_functions icu parquet json; do
            ar rcs "$stage/lib/lib${ext}_extension.a"
        done
        for cap in duckdb_loadable_extensions duckdb_httplib; do
            ar rcs "$stage/lib/lib${cap}.a"
        done
    fi
    if [[ -e $libs || -L $libs ]]; then mv -T "$libs" "$stage/old"; fi
    mv -T "$stage/lib" "$libs"
    fingerprint > "$stage/receipt"
    mv -fT "$stage/receipt" "$receipt"
)

if [[ $host == 'Darwin arm64' ]]; then
    install_macos
else
    install_linux 9>> "$cache/$mode.lock"
fi
if [[ $1 == --lib-dir ]]; then
    printf '%s\n' "$libs"
    exit 0
fi
if [[ $mode == shared ]]; then
    # The shared wrapper sets a loader path only for Blood's temporary test
    # executables. Ensure the compiler driver also handles direct-link builds.
    export BLOOD_DIRECT_LD=0
    export LD_LIBRARY_PATH="$libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    export DUCKDB_SHARED_LIBRARY="$libs/libduckdb.so"
else
    unset DUCKDB_SHARED_LIBRARY
fi
tools=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
export BLOOD_CC="$tools/$compiler"
export LIBRARY_PATH="$libs${LIBRARY_PATH:+:$LIBRARY_PATH}"
exec "$@"
