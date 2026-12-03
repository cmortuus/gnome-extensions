# Extras

## portal-restart-after-session.service

A systemd user unit that fixes apps coming up in **light mode** (or with the
wrong fonts or cursor theme) after logging out and back in, even though dark
mode is turned on.

### The problem

Apps like Brave and Electron apps (Discord, VS Code, Claude Desktop, …) ask
`xdg-desktop-portal` for your colour scheme. The portal gets those settings
from its GNOME backend, `xdg-desktop-portal-gnome`, which refuses to start
before the GNOME session is up.

If something starts the portal too early, the portal runs without its GNOME
backend for the whole session, and apps get "no preference", which means
light. That something is usually an app still running from your previous
login. You can see it happening in:

```bash
journalctl --user -b | grep -E "Dependency failed for xdg-desktop-portal-gnome|Cannot get portal"
```

### The fix

Once the graphical session is up, this unit restarts the portal if it is
already running, so it loads the GNOME backend before your apps open. If the
portal isn't running yet, it does nothing.

```bash
cp extras/portal-restart-after-session.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable portal-restart-after-session.service
```

Undo:

```bash
systemctl --user disable portal-restart-after-session.service
rm ~/.config/systemd/user/portal-restart-after-session.service
```

Apps that were already open when the portal was wrong need a full quit and
reopen. Closing their windows isn't always enough: Brave keeps running in
the background, so use Ctrl+Shift+Q.

> Don't use `Requisite=graphical-session.target` on `xdg-desktop-portal.service`
> instead. D-Bus doesn't retry the failed early start, and the portal then
> never runs for the whole session.

## wine-virtual-desktop.sh

Keeps a fullscreen Proton/Wine game up on one monitor while you use the
other. Without it, many games minimize, or drop out of fullscreen into a
window, as soon as you click on the other monitor. With Debug logging on, the
log shows `MINIMIZED "<game>"` right after the click.

That's the game reacting to losing focus, as it would on Windows. The fix is
to run the game inside a Wine *virtual desktop*: a window that holds the
game, so the game itself never sees focus leave.

In a virtual desktop the mouse isn't locked to the game, so with some games
it can slide onto the other monitor when you turn the camera. Add `--grab`
to also turn on Wine's `GrabFullscreen`, which keeps it inside the game.
Try without it first: in some games (Just Cause 3, for one) it makes the
camera misbehave.

Not every game is happy in a virtual desktop. In Just Cause 3, mouse clicks
often needed several presses to register. If that happens, undo it with
`--off`.

Find the game's Steam app id (in its store page URL), then:

```bash
# enable, sized to the monitor you play on
extras/wine-virtual-desktop.sh ~/.local/share/Steam/steamapps/compatdata/<APPID> 2560x1080
# undo
extras/wine-virtual-desktop.sh ~/.local/share/Steam/steamapps/compatdata/<APPID> --off
```

Use the `compatdata` folder of the Steam library the game is installed in.
For the Steam snap, the default library is
`~/snap/steam/common/.local/share/Steam`. If the game is running, the script
waits for it to exit, because Wine rewrites the registry on exit. A backup
of the registry is kept next to it as `user.reg.before-virtual-desktop.*`.

The setting applies to the whole Proton prefix, which normally holds just
that one game.
