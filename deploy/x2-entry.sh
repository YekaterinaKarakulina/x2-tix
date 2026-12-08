#!/bin/bash
# The X2 container's command, /opt/x2/x2-entry.sh on the server, mounted at /x2-entry.sh.
# It starts a one-node X2 on the SDK tree's temp/, which the podman volume x2temp holds: the
# first start makes the instance (x2sup -temp), and every later one reuses it (-reusefs), so
# streams survive a restart of the container and of the server.  SIGTERM stops X2 cleanly.
cd /x2sdk
# It logs when the stop begins and how long x2sup -stop took, so a stop that runs past the
# unit's 60 s, after which podman kills X2, shows where the time went.
stop() {
    local t0=$SECONDS
    echo "x2-entry: $(date -u +%FT%TZ) SIGTERM: x2sup -stop"
    x2sup -stop -initdir:temp/x2sup-0 -proc:dev1.x2sup-0-0 </dev/null
    echo "x2-entry: $(date -u +%FT%TZ) stopped, exit $?, in $((SECONDS - t0)) s"
    exit 0
}
trap stop TERM INT
if [ -e temp/x2dir ]; then
    x2sup -temp -reusefs -daemon -ui </dev/null
else
    x2sup -temp -daemon -ui </dev/null
fi
rc=$?
echo "x2-entry: x2sup exit $rc"
if [ $rc -ne 0 ]; then
    exit $rc
fi
sleep infinity &
wait
