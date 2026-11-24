#!/usr/bin/env bash
# Play the whole sale against a real X2 of image IMAGE, the gate of an SDK upgrade.
#   scripts/itest.sh [IMAGE]          (the pinned image of vendor/x2sdk/VERSION by default)
# On the server it starts an X2 of its own beside the live one (the container x2-itest on
# 127.0.0.1:3100, a fresh instance), prepares it with deploy/tix-init.sh, starts the box office
# of this checkout against it, and checks the sale end to end:
#   1. reset, then 600 robots for the best free seat: 600 sold
#   2. crash: the box office echoes the crash and dies with SIGKILL (exit 137)
#   3. 600 more robots while it is down, then a restart: it recovers from its replies
#   4. the count: 1000 sold, none twice, 200 refused
# It removes the containers and the directory it made, x2-itest, x2-tix-itest and
# /tmp/x2-tix-itest, and exits 1 on the first check that fails.
#
# X2HOST names the server (root@2.29.187.39).

set -euo pipefail
host="${X2HOST:-root@2.29.187.39}"
cd "$(dirname "$0")/.."
image="${1:-$(awk '$1 == "pinned" {print $2}' vendor/x2sdk/VERSION)}"
pnpm build:office >/dev/null
ssh "$host" 'rm -rf /tmp/x2-tix-itest && install -d -m 700 /tmp/x2-tix-itest'
scp -q dist-office/boxoffice.mjs deploy/x2-entry.sh deploy/tix-init.sh "$host:/tmp/x2-tix-itest/"
echo "itest: $image"

ssh "$host" bash -s "$image" <<'EOF'
set -euo pipefail
image="$1"
d=/tmp/x2-tix-itest
gw=ws://127.0.0.1:3100/.well-known/x2
cleanup() {
    podman rm -f -t 5 x2-tix-itest >/dev/null 2>&1 || true
    podman rm -f -t 30 x2-itest >/dev/null 2>&1 || true
    rm -rf "$d"
}
trap cleanup EXIT
fail() {
    echo "itest: FAIL: $*" >&2
    podman logs --tail 20 x2-tix-itest 2>&1 | sed 's/^/itest:   office: /' >&2 || true
    exit 1
}
cli() {
    podman run --rm --network host -e X2GW=$gw -e X2TOKEN_FILE=/run/token \
        -v $d/boxoffice.mjs:/app/boxoffice.mjs:ro -v $d/token:/run/token:ro \
        docker.io/library/node:24-slim node /app/boxoffice.mjs "$@"
}
office() {
    podman rm -f x2-tix-itest >/dev/null 2>&1 || true
    podman run -d --init --name x2-tix-itest --network host -e X2GW=$gw -e X2TOKEN_FILE=/run/token \
        -v $d/boxoffice.mjs:/app/boxoffice.mjs:ro -v $d/token:/run/token:ro \
        docker.io/library/node:24-slim node /app/boxoffice.mjs serve >/dev/null
    for i in $(seq 60); do
        podman logs x2-tix-itest 2>&1 | grep -q tix.resume && return 0
        sleep 1
    done
    fail "the box office did not start"
}
# Wait until the count reports N seats sold, then print the count.
sold() {
    local n="$1" c=""
    for i in $(seq 60); do
        c=$(cli count 2>&1 || true)
        grep -q "seats sold: $n " <<<"$c" && { echo "$c"; return 0; }
        sleep 1
    done
    fail "the count never reached $n sold: $c"
}

chmod +x $d/x2-entry.sh
podman rm -f -t 30 x2-itest x2-tix-itest >/dev/null 2>&1 || true
tsc=$(cat /sys/devices/system/cpu/cpu0/tsc_freq_khz 2>/dev/null ||
      journalctl -k -b 0 --no-pager | grep -oP 'tsc: (Refined TSC clocksource calibration|Detected) \K[0-9.]+(?= MHz)' |
          tail -1 | awk '{printf "%d", $1*1000}')
podman run -d --rm --name x2-itest --shm-size=2g --log-driver=none -p 127.0.0.1:3100:3000 \
    ${tsc:+-e X2TSCFREQKHZ=$tsc} -v $d/x2-entry.sh:/x2-entry.sh:ro "$image" /x2-entry.sh >/dev/null
for i in $(seq 120); do
    podman exec x2-itest bash -c "cd /x2sdk && echo 'user -whoami' | x2cli -r" >/dev/null 2>&1 && break
    [ "$i" = 120 ] && fail "X2 of $image did not answer in 10 minutes"
    sleep 5
done
echo "itest: X2 runs"
bash $d/tix-init.sh x2-itest $d | sed 's/^/itest: /'
office
echo "itest: the box office runs"

cli reset >/dev/null
cli sim -nmsg:600 -rate:300 -client:bot >/dev/null
sold 600 | sed 's/^/itest: after the rush: /'

cli crash >/dev/null
code=$(timeout 30 podman wait x2-tix-itest || echo timeout)
[ "$code" = 137 ] || fail "the box office did not die by SIGKILL on the crash: $code"
echo "itest: the crash killed the box office (exit 137)"
cli sim -nmsg:600 -rate:600 -client:late >/dev/null
office
grep -q "nsold:600" <<<"$(podman logs x2-tix-itest 2>&1 | grep tix.resume)" || fail "the restart did not resume with 600 sold"
echo "itest: the restart resumed with 600 sold"

c=$(sold 1000)
echo "itest: final: $c"
[ "$c" = "seats sold: 1000  sold twice: 0  refused: 200  resets: 1" ] || fail "the count is not 1000 sold, none twice, 200 refused"
echo "itest: PASS"
EOF
