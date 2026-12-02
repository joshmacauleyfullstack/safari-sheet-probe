#!/usr/bin/env bash
# Boot "$DEVICE" on the newest iOS 26 runtime and export UDID/RUNTIME to later steps.
set -euo pipefail
RUNTIME=$(xcrun simctl list runtimes -j | python3 -c "
import json, sys
rs = [r for r in json.load(sys.stdin)['runtimes'] if r['platform'] == 'iOS' and r['version'].startswith('26') and r['isAvailable']]
rs.sort(key=lambda r: [int(p) for p in r['version'].split('.')])
print(rs[-1]['identifier'])")
UDID=$(xcrun simctl create probe "$DEVICE" "$RUNTIME")
xcrun simctl boot "$UDID"
xcrun simctl bootstatus "$UDID" -b
open -a Simulator --args -CurrentDeviceUDID "$UDID"
echo "UDID=$UDID" >> "$GITHUB_ENV"
echo "RUNTIME=$RUNTIME" >> "$GITHUB_ENV"
echo "Booted $DEVICE on $RUNTIME ($UDID)"
