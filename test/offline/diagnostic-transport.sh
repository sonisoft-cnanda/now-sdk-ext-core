#!/usr/bin/env bash
# Run after npm run build. Only compiled code and the synthetic test enter this namespace.
set -euo pipefail
core=$(realpath -e -- "$(dirname -- "$0")/../..")
exec bwrap --unshare-all --die-with-parent --clearenv --setenv HOME /work --setenv PATH /usr/bin \
  --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib /lib64 --symlink usr/bin /bin \
  --dev /dev --proc /proc --tmpfs /tmp --dir /work --chdir /work \
  --ro-bind /etc/ssl/openssl.cnf /etc/ssl/openssl.cnf --file 3 /etc/hosts --file 4 /etc/passwd \
  --ro-bind "$(realpath -e -- "$(command -v node)")" /tools/node \
  --ro-bind "$core/dist" /app/dist --ro-bind "$core/package.json" /app/package.json \
  --ro-bind "$(realpath -e -- "$core/node_modules")" /app/node_modules \
  --ro-bind "$core/test/offline/diagnostic-transport.mjs" /app/test.mjs \
  /bin/sh -ec 'openssl req -x509 -nodes -newkey rsa:2048 -keyout key -out cert -days 1 -subj /CN=local-fixture.invalid -addext subjectAltName=DNS:local-fixture.invalid 2>/dev/null
    export NODE_EXTRA_CA_CERTS=/work/cert
    timeout 45 /tools/node /app/test.mjs' \
  3<<<'127.0.0.1 local-fixture.invalid localhost' 4<<<"offline:x:$(id -u):$(id -g):offline:/work:/bin/sh"
