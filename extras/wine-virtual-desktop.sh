#!/bin/bash
# Run a Proton game inside a Wine virtual desktop, so it never sees focus
# leave and doesn't minimize or drop out of fullscreen when you click on
# another monitor.
#
#   wine-virtual-desktop.sh <compatdata/APPID dir> <WIDTHxHEIGHT>        enable
#   wine-virtual-desktop.sh <compatdata/APPID dir> <WIDTHxHEIGHT> --grab
#       also turn on Wine's GrabFullscreen, which keeps the mouse inside the
#       game; it upsets the camera in some games (Just Cause 3)
#   wine-virtual-desktop.sh <compatdata/APPID dir> --off                 disable
#
# The game must not be running: Wine rewrites user.reg when it exits.
# If it is running, this waits for it (and its wineserver) to exit first.
set -euo pipefail

dir=${1:?compatdata dir}; size=${2:?WIDTHxHEIGHT or --off}; grab=${3:-}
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

python3 -I - "$reg" "$size" "$grab" <<'EOF'
import re, sys, time
path, size = sys.argv[1], sys.argv[2]
on = size != '--off'
grab = on and sys.argv[3] == '--grab'
text = open(path, encoding='utf-8').read()

def set_value(text, key, name, value):
    """Set (or with value None, remove) one string value of a registry key.
    A key left with no values is removed."""
    head = '[' + key.replace('\\', '\\\\') + '] '
    blocks = re.split(r'\n(?=\[)', text)
    line = f'"{name}"="{value}"' if value is not None else None
    for i, b in enumerate(blocks):
        if b.startswith(head):
            rows = [r for r in b.split('\n') if not r.startswith(f'"{name}"=')]
            if line:
                while rows and rows[-1] == '':
                    rows.pop()
                rows.append(line)
                rows.append('')
            if not any(r.startswith('"') or r.startswith('@') for r in rows[1:]):
                blocks.pop(i)
            else:
                blocks[i] = '\n'.join(rows)
            return '\n'.join(blocks)
    if line:
        text = text.rstrip('\n') + f'\n\n{head}{int(time.time())}\n{line}\n'
    return text

text = set_value(text, r'Software\Wine\Explorer', 'Desktop', 'Default' if on else None)
text = set_value(text, r'Software\Wine\Explorer\Desktops', 'Default', size if on else None)
text = set_value(text, r'Software\Wine\X11 Driver', 'GrabFullscreen', 'Y' if grab else None)
open(path, 'w', encoding='utf-8').write(text.rstrip('\n') + '\n')
EOF

if [ "$size" != "--off" ]; then
    echo "virtual desktop $size enabled for app $appid${grab:+, with mouse grab}"
else
    echo "virtual desktop and mouse grab disabled for app $appid"
fi
