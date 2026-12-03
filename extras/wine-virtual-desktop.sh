#!/bin/bash
# Run a Proton game inside a Wine virtual desktop, so it never sees focus
# leave and doesn't minimize or drop out of fullscreen when you click on
# another monitor.
#
#   wine-virtual-desktop.sh <compatdata/APPID dir> <WIDTHxHEIGHT>     enable
#   wine-virtual-desktop.sh <compatdata/APPID dir> --off              disable
#
# The game must not be running: Wine rewrites user.reg when it exits.
# If it is running, this waits for it (and its wineserver) to exit first.
set -euo pipefail

dir=${1:?compatdata dir}; size=${2:?WIDTHxHEIGHT or --off}
reg="$dir/pfx/user.reg"
appid=$(basename "$dir")
[ -f "$reg" ] || { echo "no $reg" >&2; exit 1; }

running() { pgrep -f "AppId=$appid( |$)" >/dev/null || pgrep -x wineserver >/dev/null; }
if running; then
    echo "waiting for app $appid and wineserver to exit…"
    while running; do sleep 2; done
    sleep 3
fi

cp -p "$reg" "$reg.before-virtual-desktop.$(date +%s)"

# Drop any earlier copy of these two keys.
python3 -I - "$reg" <<'EOF'
import re, sys
p = sys.argv[1]
s = open(p, encoding='utf-8').read()
s = re.sub(r'\n\[Software\\\\Wine\\\\Explorer(\\\\Desktops)?\] [^\n]*\n(?:(?!\n\[)[^\n]*\n?)*', '\n', s)
open(p, 'w', encoding='utf-8').write(s.rstrip('\n') + '\n')
EOF

if [ "$size" != "--off" ]; then
    t=$(date +%s)
    printf '\n[Software\\\\Wine\\\\Explorer] %s\n"Desktop"="Default"\n\n[Software\\\\Wine\\\\Explorer\\\\Desktops] %s\n"Default"="%s"\n' \
        "$t" "$t" "$size" >> "$reg"
    echo "virtual desktop $size enabled for app $appid"
else
    echo "virtual desktop disabled for app $appid"
fi
