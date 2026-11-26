#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Install, uninstall or package the GNOME Shell extensions in this repo.
#
#   ./install.sh                 link every extension into your extensions
#                                folder (edits here take effect at next login)
#   ./install.sh --copy          copy instead of link
#   ./install.sh --uninstall     disable and remove them
#   ./install.sh --pack          build installable .zip files into dist/
#
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
dest="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions"
mode="${1:-link}"

extensions=()
for meta in */metadata.json; do
    extensions+=("$(dirname "$meta")")
done

case "$mode" in
link|--link|--copy)
    mkdir -p "$dest"
    for ext in "${extensions[@]}"; do
        [ -d "$ext/schemas" ] && glib-compile-schemas "$ext/schemas"
        rm -rf "${dest:?}/$ext"
        if [ "$mode" = --copy ]; then
            cp -r "$ext" "$dest/$ext"
            echo "copied $ext"
        else
            ln -s "$PWD/$ext" "$dest/$ext"
            echo "linked $ext"
        fi
    done
    echo
    echo "Next: log out and back in (Wayland needs this to find new extensions), then run:"
    for ext in "${extensions[@]}"; do
        echo "  gnome-extensions enable $ext"
    done
    ;;
--uninstall)
    for ext in "${extensions[@]}"; do
        gnome-extensions disable "$ext" 2>/dev/null || true
        rm -rf "${dest:?}/$ext"
        echo "removed $ext"
    done
    echo "Log out and back in to fully unload them."
    ;;
--pack)
    mkdir -p dist
    for ext in "${extensions[@]}"; do
        extra=()
        for f in "$ext"/*.js; do
            case "$(basename "$f")" in extension.js|prefs.js) ;; *) extra+=(--extra-source="$(basename "$f")") ;; esac
        done
        gnome-extensions pack "$ext" --force --out-dir=dist "${extra[@]}"
    done
    ls -1 dist/
    echo "Install a zip with: gnome-extensions install --force dist/<file>.zip"
    ;;
*)
    sed -n '4,11p' "$0"
    exit 1
    ;;
esac
