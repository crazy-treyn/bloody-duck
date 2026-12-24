#!/usr/bin/env bash
# Opt-in private S3-compatible store check for the packaged browser site.
# Runs entirely inside a disposable, network-disabled Playwright container
# with locally generated Silo credentials and certificates. Nothing is
# added to production packages or npm scripts. Set DUCKDB_PRIVATE_S3_CACHE
# to an optional host directory to reuse only public downloads and npm cache.
# Set DUCKDB_PRIVATE_S3_TRIALS to a comma-separated list of trial names (or
# prefixes ending with *) to run only those browser scenarios.
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$script_dir/../.." && pwd)
harness_dir="$script_dir/private-s3"

site=${DUCKDB_WEB_SITE:-$root/build/web/installed}
case "$site" in
  /*) ;;
  *) echo "DUCKDB_WEB_SITE must be an absolute host path" >&2; exit 2 ;;
esac
if [[ ! -d "$site" ]]; then
  echo "Packaged site directory not found: $site" >&2
  exit 2
fi
site=$(cd "$site" && pwd)

cache=${DUCKDB_PRIVATE_S3_CACHE:-}
if [[ -n "$cache" ]]; then
  mkdir -p "$cache"
  cache=$(cd "$cache" && pwd)
fi

runtime=${DUCKDB_PRIVATE_S3_RUNTIME:-}
if [[ -z "$runtime" ]]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    runtime=docker
  elif command -v podman >/dev/null 2>&1 && podman info >/dev/null 2>&1; then
    runtime=podman
  else
    echo "Could not find a working docker or podman runtime" >&2
    exit 2
  fi
fi
if ! command -v "$runtime" >/dev/null 2>&1; then
  echo "Container runtime not found: $runtime" >&2
  exit 2
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required to fetch pinned test inputs" >&2
  exit 2
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "npm is required to install the locked test package" >&2
  exit 2
fi

# Pinned inputs. Keep these hashes in sync with the test package and
# web/checks/private-s3/store.mjs.
SILO_URL='https://github.com/pgsty/silo/releases/download/RELEASE.2026-12-16T00-00-00Z/silo_20261216000000.0.0_linux_amd64.tar.gz'
SILO_SHA='48145b42e519e1e0e60335e84780b490597825ca72c9ba324dc8e90cacbf61e5'
FIXTURE_URL='https://duckdb-wasm-test.s3.amazonaws.com/1e5.parquet'
FIXTURE_SHA='d42574a4410d09340caaf3421b1102bda840d6cbececd028652e9a21c43d1798'
PLAYWRIGHT_IMAGE='mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e4815b5ff11cda4a541946976a4d75be8ad3aa034198628327e1e251067d79e'

work=$(mktemp -d "${TMPDIR:-/tmp}/duckdb-private-s3.XXXXXX")
name="duckdb-private-s3-$$-$RANDOM"
cleanup() {
  "$runtime" rm -f "$name" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

fetch_pinned() {
  local url=$1 sha=$2 dest=$3 cache_name=$4
  if [[ -n "$cache" && -f "$cache/$cache_name" ]] && [[ "$(hash_file "$cache/$cache_name")" == "$sha" ]]; then
    cp "$cache/$cache_name" "$dest"
    return
  fi
  curl --proto '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 1 -o "$dest.download" "$url"
  if [[ "$(hash_file "$dest.download")" != "$sha" ]]; then
    rm -f "$dest.download"
    echo "Checksum mismatch for $cache_name" >&2
    exit 1
  fi
  mv "$dest.download" "$dest"
  if [[ -n "$cache" ]]; then
    cp "$dest" "$cache/$cache_name.tmp"
    mv "$cache/$cache_name.tmp" "$cache/$cache_name"
  fi
}

mkdir -p "$work/tools" "$work/fixture" "$work/npm"
fetch_pinned "$SILO_URL" "$SILO_SHA" "$work/silo.tar.gz" silo.tar.gz
tar -xzf "$work/silo.tar.gz" -C "$work/tools" silo
chmod 755 "$work/tools/silo"
rm -f "$work/silo.tar.gz"

fetch_pinned "$FIXTURE_URL" "$FIXTURE_SHA" "$work/fixture/1e5.parquet" 1e5.parquet

cp "$harness_dir/package.json" "$harness_dir/package-lock.json" "$work/npm/"
if [[ -n "$cache" ]]; then
  npm_cache="$cache/npm-cache"
else
  npm_cache="$work/npm-cache"
fi
(
  cd "$work/npm"
  npm_config_cache="$npm_cache" \
  npm_config_logs_max=0 \
  npm_config_update_notifier=false \
  npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
)

echo "Running private S3 check in $runtime against $site"
timeout 300s "$runtime" run --name "$name" --rm \
  --network none --shm-size 1g \
  -v "$site:/site:ro" \
  -v "$harness_dir:/harness:ro" \
  -v "$work/npm/node_modules:/node_modules:ro" \
  -v "$work/tools:/tools:ro" \
  -v "$work/fixture:/fixture:ro" \
  -e DUCKDB_WEB_SITE=/site \
  -e DUCKDB_PRIVATE_S3_SILO=/tools/silo \
  -e DUCKDB_PRIVATE_S3_CERTS=/tmp/certs \
  -e DUCKDB_PRIVATE_S3_DATA=/tmp/private-s3-data \
  -e DUCKDB_PRIVATE_S3_FIXTURE=/fixture/1e5.parquet \
  -e DUCKDB_PRIVATE_S3_TRIALS="${DUCKDB_PRIVATE_S3_TRIALS:-}" \
  -e NODE_EXTRA_CA_CERTS=/tmp/certs/public.crt \
  -e AWS_EC2_METADATA_DISABLED=true \
  -w /harness \
  "$PLAYWRIGHT_IMAGE" bash /harness/container.sh "$@"
