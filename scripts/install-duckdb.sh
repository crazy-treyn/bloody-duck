#!/usr/bin/env bash
# Download and SHA-256-verify the official DuckDB v2.0.1 static libraries for
# Linux x86-64 or Apple Silicon macOS into a local cache directory.
set -euo pipefail

print_dir=0
case "${1:-}" in
    "") ;;
    --print-dir) print_dir=1 ;;
    *) echo "Usage: $0 [--print-dir]" >&2; exit 2 ;;
esac
if (( $# > 1 )); then
    echo "Usage: $0 [--print-dir]" >&2
    exit 2
fi

version=v2.0.1
files=(libduckdb_static.a libcore_functions_extension.a libparquet_extension.a libjson_extension.a)
host=$(uname -sm)
case "$host" in
'Linux x86_64')
    if ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
        echo 'DuckDB static archives require Linux x86-64 with glibc.' >&2
        exit 1
    fi
    asset=duckdb-static-libs-linux-amd64.tar.gz
    digest=2d5655fd5948dfb0cd16df5fc8f7cdf0b37948374cf0629af995cf4a5e3a4c82
    base="${XDG_CACHE_HOME:-$HOME/.cache}/bloody-duck"
    check_sha() { printf '%s  %s\n' "$1" "$2" | sha256sum --check --status; }
    ;;
'Darwin arm64')
    asset=duckdb-static-libs-osx-arm64.tar.gz
    digest=adaada35202db67d010b06277320aa700f1313d9997b549a948349c9fd749a41
    base="${XDG_CACHE_HOME:-$HOME/Library/Caches}/bloody-duck"
    check_sha() { printf '%s  %s\n' "$1" "$2" | shasum -a 256 --check --status; }
    ;;
*)
    echo "Unsupported host '$host'. Expected Linux x86_64 or Darwin arm64." >&2
    exit 1
    ;;
esac

cache="$base/$version"
dest="$cache/static-$digest"
mkdir -p -m 700 "$cache"
cache=$(CDPATH= cd "$cache" && pwd -P)
dest="$cache/static-$digest"

ready() {
    [[ -d $1 && ! -L $1 ]] || return 1
    for f in "${files[@]}"; do
        [[ -f "$1/$f" && ! -L "$1/$f" ]] || return 1
    done
    [[ -f "$1/.verified" ]]
}

if ! ready "$dest"; then
    stage=$(mktemp -d "$cache/install.XXXXXXXX")
    trap 'rm -rf "$stage"' EXIT
    curl --disable -fsSL --retry 3 --proto '=https' \
        "https://github.com/duckdb/duckdb/releases/download/$version/$asset" \
        -o "$stage/$asset"
    if ! (cd "$stage" && check_sha "$digest" "$asset"); then
        echo "SHA-256 verification failed for $asset" >&2
        exit 1
    fi
    mkdir "$stage/lib"
    tar -xzf "$stage/$asset" -C "$stage/lib" "${files[@]}"
    printf '%s\n' "$digest" > "$stage/lib/.verified"
    if ! mv -n "$stage/lib" "$dest" 2>/dev/null || ! ready "$dest"; then
        if ! ready "$dest"; then
            echo "Failed to install DuckDB libraries into $dest" >&2
            exit 1
        fi
    fi
fi

if (( print_dir )); then
    printf '%s\n' "$dest"
else
    printf 'DuckDB %s static libraries ready in:\n  %s\n\n' "$version" "$dest"
    printf 'Run Blood commands with:\n  export LIBRARY_PATH="%s"\n' "$dest"
fi
