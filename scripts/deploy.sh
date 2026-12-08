#!/usr/bin/env bash
# Check and build x2-tix, then put it on the server that scripts/setup.sh prepared: the page in
# /srv/x2-tix, which Caddy serves at https://tix.2-29-187-39.sslip.io (deploy/Caddyfile), and
# the box office in /opt/x2-tix, which the unit x2-tix runs.  The box office restarts only when
# its bundle changed; a restart recovers from the reply stream and sells no seat twice.
#
# X2HOST names the server (root@2.29.187.39).

set -euo pipefail
host="${X2HOST:-root@2.29.187.39}"
cd "$(dirname "$0")/.."
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
pnpm build:office
pnpm build:front
rsync -a --delete dist/ "$host:/srv/x2-tix/"
echo "deploy: the page is live on $host:/srv/x2-tix"
# rsync -i itemizes a bundle whose content it sent as >f, and one whose time alone moved as .f
if rsync -a -i --checksum dist-office/boxoffice.mjs "$host:/opt/x2-tix/boxoffice.mjs" | grep -q "^>f"; then
    ssh "$host" systemctl restart x2-tix
    echo "deploy: the box office changed and restarted"
else
    ssh "$host" systemctl start x2-tix
    echo "deploy: the box office is unchanged"
fi
if rsync -a -i --checksum dist-office/front.mjs "$host:/opt/x2-tix/front.mjs" | grep -q "^>f"; then
    ssh "$host" systemctl restart x2-tix-front
    echo "deploy: the front changed and restarted"
else
    ssh "$host" systemctl start x2-tix-front
    echo "deploy: the front is unchanged"
fi
ssh "$host" 'sleep 5; systemctl is-active x2-tix >/dev/null && journalctl -u x2-tix -o cat -n 20 | grep -E "tix\.(resume|fail)" | tail -1; journalctl -u x2-tix-front -o cat -n 20 | grep -E "front\.(listen|error)|tix\.fail" | tail -1'
