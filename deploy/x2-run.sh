#!/bin/bash
# Run the X2 container in the foreground, /opt/x2/x2-run.sh on the server, which the unit x2
# starts.  It passes the CPU's TSC rate, which X2 schedules on and a VM's kernel often does not
# export, as x2sdk-start does; publishes X2's console and gateway relay on 127.0.0.1:3000
# alone, where Caddy reaches it; and keeps the instance on the volume x2temp.
# /etc/x2/image names the pinned SDK image.
set -euo pipefail
image=$(cat /etc/x2/image)
tsc=$(cat /sys/devices/system/cpu/cpu0/tsc_freq_khz 2>/dev/null ||
      journalctl -k -b 0 --no-pager | grep -oP 'tsc: (Refined TSC clocksource calibration|Detected) \K[0-9.]+(?= MHz)' |
          tail -1 | awk '{printf "%d", $1*1000}')
env=()
if [ -n "$tsc" ]; then
    env=(-e "X2TSCFREQKHZ=$tsc")
fi
podman rm -f x2 >/dev/null 2>&1 || true
exec podman run --rm --name x2 --stop-timeout 60 --shm-size=4g --log-driver=none \
    -p 127.0.0.1:3000:3000 "${env[@]}" -v x2temp:/x2sdk/temp \
    -v /opt/x2/x2-entry.sh:/x2-entry.sh:ro "$image" /x2-entry.sh
