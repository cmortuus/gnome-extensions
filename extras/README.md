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
