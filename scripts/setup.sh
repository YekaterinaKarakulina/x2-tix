#!/usr/bin/env bash
# Prepare a server for x2-tix, from a fresh Ubuntu 24.04 to a running X2 and box office unit.
# A second run changes nothing that is already in place.  It makes, in order:
#   1. the packages: podman, caddy, rsync
#   2. the pinned x2sdk image (X2SDK_IMAGE); ghcr.io needs a login first, see below
#   3. X2 as the systemd unit x2 (deploy/x2.service, x2-run.sh, x2-entry.sh): one node whose
#      instance lives on the podman volume x2temp, on 127.0.0.1:3000 alone
#   4. Caddy (deploy/Caddyfile) for https://X2DOMAIN (the console) and https://tix.X2DOMAIN
#   5. the streams under /public/tix and their ACLs: anyone writes requests, only the X2 user
#      tix writes replies, and tix and ops write resets; the users tix (the box office) and ops
#      (the operator's page), their tokens in /etc/x2-tix/token and ops.token (mode 600, never
#      printed); the box office's unit x2-tix and the operator command tix
# scripts/deploy.sh then puts the page and the box office on the server.
#
# Before the first run: the server's firewall admits TCP 22, 80 and 443, and podman on the
# server is logged in to ghcr.io (ssh root@<ip>, then podman login ghcr.io -u <GitHub user>,
# with a classic token that holds read:packages).
#
#   X2HOST       the server (root@2.29.187.39)
#   X2DOMAIN     the console's host name (the server's IP with dashes, .sslip.io)
#   X2SDK_IMAGE  the image (ghcr.io/algox2/x2sdk:0.2.1), the SDK version vendor/x2sdk copies

set -euo pipefail
host="${X2HOST:-root@2.29.187.39}"
image="${X2SDK_IMAGE:-ghcr.io/algox2/x2sdk:0.2.1}"
ip="${host#*@}"
domain="${X2DOMAIN:-${ip//./-}.sslip.io}"
cd "$(dirname "$0")/.."
if [ $# -gt 0 ]; then
    echo "setup.sh: takes no arguments; tix reset on the server opens a new sale" >&2
    exit 1
fi

# 1, 2: packages and the image
ssh "$host" bash -s "$image" <<'EOF'
set -euo pipefail
image="$1"
need=()
for p in podman caddy rsync; do
    command -v "$p" >/dev/null || need+=("$p")
done
if [ ${#need[@]} -gt 0 ]; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${need[@]}" >/dev/null
    echo "setup: installed ${need[*]}"
fi
if ! podman image exists "$image"; then
    if ! podman pull -q "$image" >/dev/null; then
        echo "setup: cannot pull $image; log in on the server first: podman login ghcr.io -u <GitHub user>, with a classic token that holds read:packages" >&2
        exit 1
    fi
    echo "setup: pulled $image"
fi
podman image exists docker.io/library/node:24-slim || podman pull -q docker.io/library/node:24-slim >/dev/null
install -d /etc/x2 /opt/x2 /opt/x2-tix /srv/x2-tix
install -d -m 700 /etc/x2-tix
EOF

# 3: X2.  When the unit or its scripts change, stop the old X2 (and the box office, which reads
# it) first, so that the old definition stops it cleanly, then install and start the new one.
changed=$(
    for f in x2.service:/etc/systemd/system/x2.service x2-run.sh:/opt/x2/x2-run.sh x2-entry.sh:/opt/x2/x2-entry.sh; do
        src="deploy/${f%%:*}"
        dst="${f#*:}"
        ssh "$host" cat "$dst" 2>/dev/null | cmp -s - "$src" || echo "$dst"
    done
    echo "$image" | ssh "$host" "cmp -s - /etc/x2/image" || echo /etc/x2/image
)
if [ -n "$changed" ]; then
    ssh "$host" 'systemctl stop x2-tix 2>/dev/null || true; systemctl stop x2 2>/dev/null || true; podman stop -t 60 x2 >/dev/null 2>&1 || true'
    scp -q deploy/x2.service "$host:/etc/systemd/system/x2.service"
    scp -q deploy/x2-run.sh deploy/x2-entry.sh "$host:/opt/x2/"
    echo "$image" | ssh "$host" 'cat > /etc/x2/image && chmod +x /opt/x2/x2-run.sh /opt/x2/x2-entry.sh && rm -f /root/x2-entry.sh && systemctl daemon-reload'
    echo "setup: installed X2's unit: $(echo $changed)"
fi
ssh "$host" bash -s <<'EOF'
set -euo pipefail
systemctl enable x2 2>/dev/null
systemctl start x2
for i in $(seq 120); do
    if podman exec x2 bash -c "echo 'user -whoami' | x2cli -r" >/dev/null 2>&1; then
        echo "setup: X2 runs"
        exit 0
    fi
    sleep 5
done
echo "setup: X2 does not answer after 10 minutes; journalctl -u x2 says why" >&2
exit 1
EOF

# 4: Caddy, for this server's host names
sed "s/2-29-187-39\.sslip\.io/$domain/g" deploy/Caddyfile > "${TMPDIR:-/tmp}/x2-tix.Caddyfile.$$"
if ! ssh "$host" cat /etc/caddy/Caddyfile 2>/dev/null | cmp -s - "${TMPDIR:-/tmp}/x2-tix.Caddyfile.$$"; then
    scp -q "${TMPDIR:-/tmp}/x2-tix.Caddyfile.$$" "$host:/etc/caddy/Caddyfile"
    ssh "$host" 'caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 && systemctl reload-or-restart caddy'
    echo "setup: Caddy serves https://$domain and https://tix.$domain"
fi
rm -f "${TMPDIR:-/tmp}/x2-tix.Caddyfile.$$"

# 5: the streams, the user tix, the box office's unit
ssh "$host" podman exec -i x2 bash -s <<'EOF'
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
ssh "$host" bash -s "$domain" <<'EOF'
set -euo pipefail
echo "$1" > /etc/x2-tix/domain
# Create X2 user USER once and keep its first token in FILE (mode 600); the token is never printed.
token() {
    local user="$1" file="$2"
    if [ -s "$file" ]; then
        echo "setup: the X2 user $user has its token"
        return
    fi
    out=$(podman exec x2 bash -c "echo 'user $user -create -enable:Y' | x2cli -r")
    tok=$(awk 'NR==2 && $1 ~ /^x2txn/ {print $2}' <<<"$out")
    if ! grep -q -E '^[^.[:space:]]+\.[^[:space:]]+$' <<<"$tok"; then
        echo "setup: user $user -create printed no token; does the user exist without $file?" >&2
        exit 1
    fi
    (umask 077; printf '%s\n' "$tok" > "$file")
    echo "setup: created the X2 user $user and its token"
}
# tix: the box office, which writes replies and resets; ops: the operator's page, resets alone
token tix /etc/x2-tix/token
token ops /etc/x2-tix/ops.token
podman exec x2 bash -c "printf '%s\n' 'acl /public/tix/reply -addperm:tix:+w' 'acl /public/tix/ctl -addperm:tix:+w' 'acl /public/tix/ctl -addperm:ops:+w' | x2cli -r >/dev/null"
EOF
scp -q deploy/x2-tix.service "$host:/etc/systemd/system/x2-tix.service"
scp -q deploy/tix "$host:/usr/local/bin/tix"
ssh "$host" 'chmod +x /usr/local/bin/tix && systemctl daemon-reload && systemctl enable x2-tix 2>/dev/null'
# a box office deploy.sh put there before runs again; a new server gets it from deploy.sh
if ssh "$host" test -s /opt/x2-tix/boxoffice.mjs; then
    ssh "$host" systemctl start x2-tix
    echo "setup: the box office runs"
fi
echo "setup: the server is ready; scripts/deploy.sh publishes the page and the box office"
