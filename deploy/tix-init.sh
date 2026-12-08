#!/bin/bash
# Prepare an X2 for x2-tix, /opt/x2-tix/tix-init.sh on the server:
#   tix-init.sh <X2 container> <token dir>
# It makes the streams under /public/tix and their ACLs (only front, the front, writes the buyers'
# requests, and tix too, for its load test; only ops, the admin, writes the catalog; only tix,
# the box office, writes the replies and the stats), retires samp_tix (a userproc tix) where one
# runs, and creates the X2 users tix, ops and front with their first tokens in <token
# dir>/token, ops.token and front.token, mode 600, never printed.  A second run
# changes nothing.  scripts/setup.sh runs it on the server's X2, scripts/itest.sh on its own.
set -euo pipefail
ctr="$1"
dir="$2"
install -d -m 700 "$dir"
x2cli() {
    podman exec -i "$ctr" bash -c 'cd /x2sdk && x2cli -r'
}

printf '%s\n' \
    'path /public/tix -create -t:dir -p' \
    'path /public/tix/req -create -p -parent:/sys/txn/part-1' \
    'path /public/tix/reply /public/tix/catalog /public/tix/stats -create -p' \
    'acl /public/tix/req -addperm:all:-w' \
    'acl /public/tix/reply -addperm:all:-w' \
    'acl /public/tix/catalog -addperm:all:-w' \
    'acl /public/tix/stats -addperm:all:-w' | x2cli >/dev/null
echo "tix-init: streams and ACLs under /public/tix"
if echo 'userproc tix -ssim' | x2cli | grep -q -E '^x2rest.Userproc .* name:tix( |$)'; then
    echo 'userproc tix -del' | x2cli >/dev/null
    echo "tix-init: retired the userproc tix (samp_tix)"
fi

# Create X2 user USER once and keep its first token in FILE.
token() {
    local user="$1" file="$2" out tok
    if [ -s "$file" ]; then
        echo "tix-init: the X2 user $user has its token"
        return
    fi
    out=$(echo "user $user -create -enable:Y" | x2cli)
    tok=$(awk 'NR==2 && $1 ~ /^x2txn/ {print $2}' <<<"$out")
    if ! grep -q -E '^[^.[:space:]]+\.[^[:space:]]+$' <<<"$tok"; then
        echo "tix-init: user $user -create printed no token; does the user exist without $file?" >&2
        exit 1
    fi
    (umask 077; printf '%s\n' "$tok" > "$file")
    echo "tix-init: created the X2 user $user and its token"
}
token tix "$dir/token"
token ops "$dir/ops.token"
token front "$dir/front.token"
printf '%s\n' \
    'acl /public/tix/reply -addperm:tix:+w' \
    'acl /public/tix/stats -addperm:tix:+w' \
    'acl /public/tix/catalog -addperm:ops:+w' \
    'acl /public/tix/req -addperm:front:+w' \
    'acl /public/tix/req -addperm:tix:+w' | x2cli >/dev/null
