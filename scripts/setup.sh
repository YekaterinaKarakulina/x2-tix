#!/usr/bin/env bash
# Prepare the X2 server for x2-tix, once per server; a second run changes nothing that is
# already in place.  It makes:
#   - the streams under /public/tix: req and ctl on one partition, reply, and their ACLs:
#     anyone writes requests, only the box office's user tix writes replies and resets
#   - the X2 user tix, with its token in /etc/x2-tix/token (mode 600, never printed)
#   - the box office's systemd unit x2-tix and the operator command tix (deploy/)
# It retires samp_tix, the box office of the SDK image, when a userproc tix runs it.
# scripts/deploy.sh then puts the box office and the page on the server.
#
# X2HOST names the server (root@2.29.187.39), X2CTR the X2 container (x2).

set -euo pipefail
host="${X2HOST:-root@2.29.187.39}"
ctr="${X2CTR:-x2}"
cd "$(dirname "$0")/.."
if [ $# -gt 0 ]; then
    echo "setup.sh: takes no arguments; tix reset on the server opens a new sale" >&2
    exit 1
fi

ssh "$host" podman exec -i "$ctr" bash -s <<'EOF'
set -euo pipefail
cd /x2sdk
printf '%s\n' \
    'path /public/tix -create -t:dir -p' \
    'path /public/tix/req /public/tix/ctl -create -p -parent:/sys/txn/part-1' \
    'path /public/tix/reply -create -p' \
    'acl /public/tix/ctl -addperm:all:-w' \
    'acl /public/tix/reply -addperm:all:-w' | x2cli -r >/dev/null
echo "setup: streams and ACLs under /public/tix"
if echo 'userproc tix -ssim' | x2cli -r | grep -q -E '^x2rest.Userproc .* name:tix( |$)'; then
    echo 'userproc tix -del' | x2cli -r >/dev/null
    echo "setup: retired the userproc tix (samp_tix)"
fi
EOF

ssh "$host" bash -s <<'EOF'
set -euo pipefail
install -d -m 700 /etc/x2-tix
if [ ! -s /etc/x2-tix/token ]; then
    out=$(podman exec x2 bash -c "echo 'user tix -create -enable:Y' | x2cli -r")
    tok=$(awk 'NR==2 && $1 ~ /^x2txn/ {print $2}' <<<"$out")
    if ! grep -q -E '^[^.[:space:]]+\.[^[:space:]]+$' <<<"$tok"; then
        echo "setup: user tix -create printed no token; does the user exist without /etc/x2-tix/token?" >&2
        exit 1
    fi
    (umask 077; printf '%s\n' "$tok" > /etc/x2-tix/token)
    echo "setup: created the X2 user tix and its token"
else
    echo "setup: the X2 user tix has its token"
fi
podman exec x2 bash -c "printf '%s\n' 'acl /public/tix/reply -addperm:tix:+w' 'acl /public/tix/ctl -addperm:tix:+w' | x2cli -r >/dev/null"
podman pull -q docker.io/library/node:24-slim >/dev/null
install -d /opt/x2-tix /srv/x2-tix
EOF
scp -q deploy/x2-tix.service "$host:/etc/systemd/system/x2-tix.service"
scp -q deploy/tix "$host:/usr/local/bin/tix"
ssh "$host" 'systemctl daemon-reload && systemctl enable x2-tix 2>/dev/null'
echo "setup: x2-tix unit and the tix command installed; scripts/deploy.sh starts the box office"
