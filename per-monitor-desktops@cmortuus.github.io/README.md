# Per-Monitor Desktops

Independent desktops (workspaces) on each monitor for GNOME Shell 50.

GNOME's workspaces are global: switching workspace changes every monitor at
once. With this extension, each monitor has its own desktops, and the
workspace shortcuts switch **only the monitor under the mouse cursor**.

It also reopens your apps at login and puts each window back where it was:
same monitor, desktop, position and size.

## Features

- **Per-monitor switching with your existing shortcuts.** It takes over
  GNOME's own workspace keybindings, so whatever you already use keeps
  working, including any you've customized.
- **Move a window to another desktop** on its own monitor; the view follows
  the window, like in stock GNOME.
- **Outside switches are corrected too.** If something else switches
  workspace, only the monitor with the newly focused window changes. That
  includes Alt+Tab or a dock click onto a window on a hidden desktop, a
  notification opening its window, or an app raising itself.
- **Dock click cycles through an app's windows.** With the dock set to
  "Cycle through windows", each click on a focused app goes to its next
  window, wherever it is: monitors left to right, then desktop, then the
  order the windows were opened. A window on a hidden desktop switches only
  its own monitor. See [Dock](#dock).
- **Games that move themselves between monitors stay put.** Fullscreen games
  often jump to another monitor on their own. If one does that while its
  desktop is hidden, it's moved back, so it doesn't end up on the other
  monitor's desktops.
- **Optional slide animation** that animates only the monitor that changed.
- **"Desktop N" popup** on the monitor that changed.
- **Top bar indicator** showing each monitor's current desktop, left to
  right, for example `1 │ 3`.
- **Reopen windows at login.** See [Session restore](#session-restore).
- **Debug logging** for tracking down odd behaviour, including which other
  extension moved or resized a window.

## Shortcuts

These are GNOME's standard workspace shortcuts. The defaults are listed
below; yours may differ. Change them in **Settings → Keyboard → View and
Customize Shortcuts → Navigation**.

| Action | Default shortcut | With this extension |
|---|---|---|
| Switch to workspace on the left / right | Super+Page Up / Page Down, Ctrl+Alt+← / → | Switches only the monitor under the cursor |
| Switch to workspace 1 / last | Super+Home / End | Same, for the monitor under the cursor |
| Switch to workspace 1–12 | unset by default | Same |
| Move window one workspace left / right | Super+Shift+Page Up / Page Down, Ctrl+Shift+Alt+← / → | Moves the focused window on its own monitor, then follows it |
| Move window to workspace 1 / last / 1–12 | Super+Shift+Home / End | Same |

Desktops don't wrap around: "right" on the last desktop does nothing.

## Settings

Open them with `gnome-extensions prefs per-monitor-desktops@cmortuus.github.io`,
or from the Extensions app.

| Setting | Default | Description |
|---|---|---|
| Desktops per monitor | 4 | 2–12 |
| Show popup on switch | on | "Desktop N" on the monitor that changed |
| Show top bar indicator | on | Each monitor's desktop, left to right |
| Slide animation | off | Slides only the monitor that changed |
| Dock click cycles windows in order | on | See [Dock](#dock) |
| Reopen windows at login | on | See below |
| Never reopen | empty | Comma-separated app ids, e.g. `org.gnome.Nautilus` |
| Debug logging | off | Writes `[pmd]` lines to the journal |

All settings are also available with `gsettings`. The commands need the
schema folder, because user extensions keep their schemas there:

```bash
S=~/.local/share/gnome-shell/extensions/per-monitor-desktops@cmortuus.github.io/schemas
gsettings --schemadir $S list-recursively org.gnome.shell.extensions.per-monitor-desktops
gsettings --schemadir $S set org.gnome.shell.extensions.per-monitor-desktops num-desktops 6
```

### GNOME settings it changes

Per-monitor desktops need a fixed set of workspaces that span every monitor.
While the extension is enabled it sets:

| GNOME setting | Value |
|---|---|
| `org.gnome.mutter dynamic-workspaces` | `false` |
| `org.gnome.mutter workspaces-only-on-primary` | `false` |
| `org.gnome.desktop.wm.preferences num-workspaces` | the "Desktops per monitor" setting |

Your previous values are saved and **restored when you disable the
extension**.

## Dock

Works with Ubuntu Dock and Dash to Dock. Set the dock's click action to
**Cycle through windows**: in Ubuntu, **Settings → Ubuntu Desktop → Dock →
Configure dock behavior**, or:

```bash
gsettings set org.gnome.shell.extensions.dash-to-dock click-action 'cycle-windows'
```

Clicking an app that isn't focused goes to its most recent window. Each
further click goes to the next window in a fixed order (left monitor first,
then by desktop, then opening order) and wraps around. Scrolling on the icon
with the scroll action set to "Cycle through windows" uses the same order.

The dock's own cycling orders windows by most-recently-used and forgets its
place after 3 seconds, so slow clicks bounce between the two most recent
windows. The extension replaces it with the fixed order. Turn off **Dock
click cycles windows in order** to get the dock's version back.

## Session restore

**Saving.** A couple of seconds after any window opens, closes, moves,
resizes or changes desktop, the open windows are written to:

```
~/.local/state/per-monitor-desktops/session.json
```

For each window it records the app id, window class and title, monitor,
desktop, position, size, and whether it was maximized, fullscreen, minimized
or on all desktops. The file stays on your computer and is never sent
anywhere. Window titles can include things like web page or document names.
Delete the file whenever you like; it's rewritten as soon as anything
changes.

**Logging out.** When a logout, restart or shutdown starts, saving freezes,
so the apps closing during shutdown don't empty the list. The extension
hears about logouts and restarts from the GNOME menu through gnome-session,
and about `reboot` or `shutdown` from a terminal through systemd-logind.

**Logging in.** About 3 seconds after login (so your startup apps open
first), each saved app is launched once, unless it's already running. As
windows appear, they're matched to the saved ones for that app (same title
first, then in order) and put back. If an app opens fewer windows than were
saved and can open new windows, the extension asks it for more after 10
seconds. After 90 seconds it stops waiting.

Turning the extension on in the middle of a session never launches anything;
only a real login does.

**What it can't do**

- What's *inside* a window comes back only if the app restores it itself.
  Browsers usually restore their tabs; most terminals and editors start
  fresh.
- Only apps with a launcher (a `.desktop` file) can be reopened. Programs
  started from a terminal, and some AppImages, can't be.
- An app that is slow to restore its own windows can end up with extras,
  because of the "ask for more windows after 10 seconds" step. Add it to
  **Never reopen** if that happens.
- Windows of one app that share a title may come back in swapped places.

## How it works

GNOME still has one set of global workspaces underneath. The extension keeps
a label table for every monitor:

```
labels[monitor][realWorkspace] = desktop
```

A monitor shows `labels[monitor][activeWorkspace]`. To switch the cursor's
monitor to desktop *D*:

1. Find the real workspace *R* that holds *D* on that monitor.
2. On every **other** monitor, swap its windows between the active workspace
   and *R*, and swap their labels.
3. Activate *R*.

The cursor's monitor changes; the other monitors end up showing exactly what
they showed before. Because the state is only labels, anything that
activates a real workspace stays consistent. When something outside the
extension does it, the same swap runs just before the next frame is drawn,
so nothing flickers.

GNOME's own workspace slide is turned off, because it would slide every
monitor. The optional animation slides copies of the old and new windows
across the one monitor that changed.

## Compatibility and known limits

- **GNOME Shell 50 only.** Tested on Ubuntu, Wayland, two monitors. X11
  should work but hasn't been tested.
- In the **Overview**, each monitor's workspaces and thumbnails show that
  monitor's own desktops in order (1, 2, 3, 4). Clicking a thumbnail or a
  workspace, scrolling, Page Up/Down and touchpad swipes switch only the
  monitor they happen on. The dots in the Activities button show the
  primary monitor's desktop.
- **Touchpad workspace swipes** outside the Overview use GNOME's own gesture
  animation, which slides every monitor during the swipe.
- Other extensions that manage workspaces, such as workspace indicators or
  matrix and grid workspace layouts, are likely to conflict.
- **Tiling Assistant** (on by default in Ubuntu) untiles a window whenever
  its workspace changes. The extension tells it to ignore the moves it makes
  behind the scenes, so tiled windows keep their size. Tiling Assistant still
  moves and resizes windows on its own (tile groups, the tiling popup,
  restoring tiles); with Debug logging on, its calls show up with
  `tiling-assistant` in the file path.
- **Desktop Icons (DING)**, also on by default in Ubuntu, refocuses a window
  after every switch. When that would switch workspace again, the extension
  undoes it; the log shows `undoing (Desktop Icons refocus…)`.

## Troubleshooting

**See what it's doing.** Turn on **Debug logging**, then watch:

```bash
journalctl --user -f -o cat | grep -F '[pmd]'
```

| Log line | Meaning |
|---|---|
| `KEY …` | A workspace shortcut was pressed, and which monitor the cursor was on |
| `SWITCH monN desktop A -> B` | A per-monitor switch, with the windows moved on each monitor |
| `EXTERNAL workspace switch` / `fix-up` | Something else switched workspace, and the correction applied |
| `CALL move_resize_frame(…) … from …` | Other code moved or resized a window. The stack shows which file, e.g. another extension |
| `RESIZE` | A window changed size |
| `MINIMIZED` / `UNMINIMIZED` | A window was minimized or restored. Fullscreen games often minimize themselves when they lose focus |
| `DOCK cycle N/M` | A dock click went to an app's window N of M |
| `window on a hidden desktop moved itself` | A window (usually a game) jumped monitors while hidden and was moved back |
| `labels rebuilt (monitors changed)` | A monitor was added or removed, or woke from sleep. Desktop numbers reset |
| `session: …` | Session save and restore activity |

**Both monitors switched together.** Look for an `EXTERNAL workspace
switch` line without a `fix-up` after it, and open an issue with the log.

**Nothing happens after installing.** On Wayland you must log out and back
in once after installing, then enable it. Check
`gnome-extensions info per-monitor-desktops@cmortuus.github.io`. The state
should be `ACTIVE`; if it shows an error, include it in your bug report.

**Apps come up in light mode after logging back in.** That isn't this
extension. See [extras](../extras/README.md).

## Development

The extension is plain GJS with no build step. Code layout:

| File | Contents |
|---|---|
| `extension.js` | Label table, keybindings, switching, outside-switch fix-up, animation, indicator, debug logging |
| `session.js` | Session save and restore, plus the logout/shutdown hooks |
| `overview.js` | Per-monitor Overview: desktop-ordered workspaces and thumbnails, clicks, scroll and swipes |
| `prefs.js` | Settings window |
| `schemas/` | GSettings schema |

On Wayland, code changes load only at your next login. To test without
logging out, run a throwaway headless shell with two virtual monitors:

```bash
dbus-run-session -- gnome-shell --headless --virtual-monitor 1280x720 --virtual-monitor 1280x720
```

Use `GSETTINGS_BACKEND=memory` and a separate `HOME` so it doesn't touch
your real settings. Keep `XDG_RUNTIME_DIR` short: Wayland socket paths are
limited to 108 characters.
