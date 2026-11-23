#!/usr/bin/env bash
# Set up the box office of x2-tix on the X2 server: the streams under /public/tix,
# their ACLs, and samp_tix -serve as the userproc tix.  The steps are the x2ui Tickets
# demo's (x2 data/x2uicfg/scriptstep.ssim, tix/script.stream, .office, .ready).
# A second run keeps the streams and a running box office, so it is safe to repeat.
#
#   scripts/setup.sh            set up, leave the sale as it is
#   scripts/setup.sh -reset     also open a new sale: every seat goes back on sale
#
# X2HOST names the server (root@2.29.187.39), X2CTR the X2 container (x2).

set -euo pipefail
host="${X2HOST:-root@2.29.187.39}"
ctr="${X2CTR:-x2}"
reset=N
case "${1:-}" in
    "") ;;
    -reset) reset=Y ;;
    *) echo "setup.sh: unknown argument: $1 (only -reset)" >&2; exit 1 ;;
esac

ssh "$host" podman exec -i "$ctr" bash -s "$reset" <<'EOF'
set -euo pipefail
cd /x2sdk
reset="$1"
printf '%s\n' \
    'path /public/tix -create -t:dir -p' \
    'path /public/tix/req /public/tix/ctl -create -p -parent:/sys/txn/part-1' \
    'path /public/tix/reply /public/tix/state -create -p' \
    'path /public/tix/seat -create -p -keyed' \
    'acl /public/tix/req -addperm:ui:+w' \
    'acl /public/tix/ctl -addperm:all:-w' \
    'acl /public/tix/reply -addperm:all:-w' \
    'acl /public/tix/seat -addperm:all:-w' \
    'acl /public/tix/state -addperm:all:-w' | x2cli -r >/dev/null
echo "setup: streams and ACLs under /public/tix"
if echo 'userproc tix -ssim' | x2cli -r | grep -q -E '^x2rest.Userproc .* name:tix( |$)'; then
    echo "setup: box office tix exists"
else
    echo "userproc tix -t:native-api -create -cmd:'samp_tix -serve -ckpt_every:200'" | x2cli -r >/dev/null
    echo "setup: box office tix created"
fi
for i in $(seq 300); do
    echo 'userproc tix -ssim' | x2cli -r | grep -q state:run && break
    if [ "$i" = 300 ]; then echo "setup: box office tix not running after 60 s" >&2; exit 1; fi
    sleep 0.2
done
echo "setup: box office tix runs"
if [ "$reset" = Y ]; then
    samp_tix -r -reset -client:ops
    echo "setup: new sale opened"
fi
EOF
