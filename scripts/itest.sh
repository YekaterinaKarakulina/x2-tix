#!/usr/bin/env bash
# Play the whole sale against a real X2 of image IMAGE, the gate of an SDK upgrade.
#   scripts/itest.sh [IMAGE]          (the pinned image of vendor/x2sdk/VERSION by default)
# On the server it starts an X2 of its own beside the live one (the container x2-itest on
# 127.0.0.1:3100, a fresh instance), prepares it with deploy/tix-init.sh, starts the box office
# of this checkout against it, and checks the sale end to end:
#   1. the operator (ops) puts an event of 1000 seats on sale; 600 robots buy: 600 sold
#   2. a crash: podman kills the box office with SIGKILL (exit 137)
#   3. 600 more robots while it is down, then a restart: it recovers from its replies
#   4. the count: 1000 sold, none twice, 200 refused
#   5. the operator pauses the sale; 10 more robots: all refused, still 1000 sold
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

# the remote script's last line is itest: PASS; a run that ends without it failed, whatever its
# exit status, so the verdict rests on what the run printed
ssh "$host" bash -s "$image" <<'EOF' | tee /dev/stderr | grep -q '^itest: PASS$' || { echo "itest: FAIL: the run ended without itest: PASS" >&2; exit 1; }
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
# Run boxoffice with the token of user TOKEN (token: tix, ops.token: ops).  Only with IN set
# does it read stdin: this script itself arrives on bash's stdin, which a podman run -i would
# swallow, ending the script early with exit 0.
as() {
    local token="$1"
    shift
    podman run --rm ${IN:+-i} --network host -e X2GW=$gw -e X2TOKEN_FILE=/run/token \
        -v $d/boxoffice.mjs:/app/boxoffice.mjs:ro -v $d/$token:/run/token:ro \
        docker.io/library/node:24-slim node /app/boxoffice.mjs "$@"
}
cli() {
    as token "$@"
}
# Write version STATE of the itest event, every seat of the hall on sale at one price.
event() {
    printf '%s' '{"id":"itest","kind":"concert","title":"itest","date":"2026-12-31T20:00","venue":"Arena","currency":"EUR",
"categories":[{"id":"all","name":"All","price":10,"color":"#5b6fd6"}],
"rules":[{"category":"all","section":"Floor"},{"category":"all","section":"A"},{"category":"all","section":"B"},
{"category":"all","section":"C"},{"category":"all","section":"D"},{"category":"all","section":"E"},
{"category":"all","section":"F"},{"category":"all","section":"G"},{"category":"all","section":"H"}],
"state":"'"$1"'"}' | IN=1 as ops.token event -file:- >/dev/null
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
        c=$(cli count -event:itest 2>&1 || true)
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

event on_sale
echo "itest: the operator put the event on sale"
cli sim -event:itest -nmsg:600 -rate:300 -client:bot >/dev/null
sold 600 | sed 's/^/itest: after the rush: /'

podman kill -s KILL x2-tix-itest >/dev/null
code=$(timeout 30 podman wait x2-tix-itest || echo timeout)
[ "$code" = 137 ] || fail "the box office did not die by SIGKILL: $code"
echo "itest: SIGKILL killed the box office (exit 137)"
cli sim -event:itest -nmsg:600 -rate:600 -client:late >/dev/null
office
grep -q "nsold:600" <<<"$(podman logs x2-tix-itest 2>&1 | grep tix.resume)" || fail "the restart did not resume with 600 sold"
echo "itest: the restart resumed with 600 sold"

c=$(sold 1000)
echo "itest: after the restart: $c"
[ "$c" = "event: itest  seats sold: 1000  sold twice: 0  held: 0  refused: 200  revenue: 10000" ] || fail "the count is not 1000 sold, none twice, 200 refused"

event paused
sleep 2
cli sim -event:itest -nmsg:10 -rate:100 -client:paused >/dev/null
for i in $(seq 30); do
    c=$(cli count -event:itest 2>&1 || true)
    grep -q "refused: 210 " <<<"$c" && break
    sleep 1
done
echo "itest: after the pause: $c"
[ "$c" = "event: itest  seats sold: 1000  sold twice: 0  held: 0  refused: 210  revenue: 10000" ] || fail "the paused sale is not 10 more refused"
echo "itest: PASS"
EOF
