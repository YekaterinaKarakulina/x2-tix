#!/usr/bin/env bash
# Build the hall page and copy it to the server, where Caddy serves /srv/x2-tix at
# https://tix.2-29-187-39.sslip.io and relays /.well-known/x2 to X2 (deploy/Caddyfile).
#
# X2HOST names the server (root@2.29.187.39).

set -euo pipefail
host="${X2HOST:-root@2.29.187.39}"
cd "$(dirname "$0")/.."
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
rsync -a --delete dist/ "$host:/srv/x2-tix/"
echo "deploy: dist/ is live on $host:/srv/x2-tix"
