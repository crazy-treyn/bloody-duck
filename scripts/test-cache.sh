#!/usr/bin/env bash
# Test installation and recovery without modifying the user's cached artifacts.
set -euo pipefail
trap 'echo "Cache check failed at line $LINENO" >&2' ERR
root=$(cd "$(dirname "$0")/.." && pwd -P)
wrapper="$root/scripts/with-duckdb.sh"
version=v2.0.1

# The only network access permitted in this test is the normal first install.
for mode in static shared; do
    DUCKDB_LINK="$mode" "$wrapper" true
done
source_cache=$(cd "${XDG_CACHE_HOME:-$HOME/.cache}/duckdb-blood/$version" && pwd -P)
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/cache with spaces"
ln -s "$work/cache with spaces" "$work/xdg"
export XDG_CACHE_HOME="$work/xdg"
cache="$XDG_CACHE_HOME/duckdb-blood/$version"
mkdir -p "$cache"
export PATH="$work/bin:$PATH" CURL_TRACE="$work/downloads"
cat > "$work/bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo attempted >> "$CURL_TRACE"
while (( $# )); do
    if [[ $1 == -o || $1 == --output ]]; then
        cp -- "${TEST_DOWNLOAD:?unexpected network request}" "$2"
        exit 0
    fi
    shift
done
exit 1
EOF
chmod +x "$work/bin/curl"
unset TEST_DOWNLOAD

expect_refusal() {
    if "$wrapper" touch "$work/ran" > "$work/error" 2>&1 || [[ -e "$work/ran" ]]; then
        echo "Wrapper ran a command with an invalid cache" >&2
        exit 1
    fi
}

# A symlink above duckdb-blood is fine. The project-specific paths must
# never redirect writes or permission changes into an unrelated directory.
for path in duckdb-blood "duckdb-blood/$version"; do
    bad="$work/bad-${path##*/}"
    mkdir -p "$bad/$(dirname "$path")" "$bad/unrelated"
    chmod 750 "$bad/unrelated"
    ln -s "$bad/unrelated" "$bad/$path"
    XDG_CACHE_HOME="$bad" DUCKDB_LINK=static expect_refusal
    [[ $(stat -c %a "$bad/unrelated") == 750 ]]
    [[ -z $(find "$bad/unrelated" -mindepth 1 -print -quit) ]]
done
[[ ! -e "$CURL_TRACE" ]]

for mode in static shared; do
    export DUCKDB_LINK="$mode"
    ln -s "$work/unrelated.lock" "$cache/$mode.lock"
    expect_refusal
    [[ ! -e "$work/unrelated.lock" ]]
    rm "$cache/$mode.lock"
    asset="duckdb-$mode-libs-linux-amd64.tar.gz"
    archive="$cache/$asset"
    cp -- "$source_cache/$asset" "$archive"
    jobs=()
    for i in {1..4}; do
        "$wrapper" bash -euc '
            libs=${LIBRARY_PATH%%:*}
            [[ -s "$libs/libduckdb_static.a" && -x "$BLOOD_CC" ]]
            if [[ $DUCKDB_LINK == shared ]]; then
                [[ $DUCKDB_SHARED_LIBRARY == "$libs/libduckdb.so" && -s $DUCKDB_SHARED_LIBRARY ]]
                [[ ${LD_LIBRARY_PATH%%:*} == "$libs" ]]
                echo "$DUCKDB_SHARED_LIBRARY"
            else
                [[ -z ${DUCKDB_SHARED_LIBRARY:-} ]]
                echo "$libs/libduckdb_static.a"
            fi
        ' > "$work/result-$i" &
        jobs+=("$!")
    done
    failed=0
    for pid in "${jobs[@]}"; do wait "$pid" || failed=1; done
    (( failed == 0 ))
    for i in {2..4}; do cmp "$work/result-1" "$work/result-$i"; done
    lib=$(<"$work/result-1")
    # Only damage the scratch install, never an original or linked library.
    [[ $lib == "$work/cache with spaces/duckdb-blood/$version/"* && ! -L $lib ]]
    before=$(stat -c '%i %z' "$lib")
    "$wrapper" true
    [[ $(stat -c '%i %z' "$lib") == "$before" ]]

    sha256sum "$lib" > "$work/expected"
    touch -r "$lib" "$work/mtime"
    printf BROKEN | dd of="$lib" conv=notrunc status=none
    touch -r "$work/mtime" "$lib"
    "$wrapper" true
    sha256sum --check --status "$work/expected"
    ln -s "$lib" "${lib%/*}/.extra"
    "$wrapper" true
    [[ ! -L ${lib%/*}/.extra && ! -e "$CURL_TRACE" ]]

    # Both a damaged archive and a bad replacement must fail closed.
    printf broken > "$archive"
    TEST_DOWNLOAD="$archive" expect_refusal
    grep -q 'checksum mismatch' "$work/error"
    TEST_DOWNLOAD="$source_cache/$asset" "$wrapper" true
    [[ $(wc -l < "$CURL_TRACE") == 2 ]]
    rm "$CURL_TRACE"
    cmp "$source_cache/$asset" "$archive"
    sha256sum --check --status "$work/expected"
    [[ -z $(find "$cache" -name 'install.*' -print -quit) ]]
    echo "DuckDB cache tests passed ($mode)"
done
