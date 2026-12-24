#!/usr/bin/env bash
set -euo pipefail

# Ephemeral TLS material for the local Silo origin. The browser contexts
# ignore certificate errors; Node trusts this temporary CA via
# NODE_EXTRA_CA_CERTS set by the maintainer script.
mkdir -p /tmp/certs
chmod 700 /tmp/certs
umask 077
if ! openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 \
  -keyout /tmp/certs/private.key -out /tmp/certs/public.crt \
  -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' \
  >/tmp/openssl.log 2>&1; then
  cat /tmp/openssl.log >&2
  exit 1
fi
chmod 644 /tmp/certs/public.crt

exec node /harness/run.mjs "$@"
