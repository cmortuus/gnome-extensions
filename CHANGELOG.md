# Changelog

## Per-Monitor Desktops

### 2 — 2026-11-27

- Fix: tiled windows on other monitors no longer snap back to their old size
  on every switch. Tiling Assistant untiles a window whenever its workspace
  changes; it now ignores the extension's behind-the-scenes moves.
- Fix: a switch could bounce straight back. Desktop Icons (DING) refocuses
  the top window after every switch, and if that window had just been moved
  to a hidden desktop, the refocus switched workspace again. Those switches
  are now undone before they're drawn.
- Debug log: other extensions' window calls are logged even when they happen
  in reaction to one of our switches; less noise from popups and tooltips.

### 1 — 2026-11-26

First release.

- Independent desktops per monitor; GNOME's workspace shortcuts switch only
  the monitor under the cursor.
- Outside workspace switches (Alt+Tab, dock, apps raising themselves) are
  corrected so they change only one monitor.
- Optional per-monitor slide animation, "Desktop N" popup, top bar indicator.
- Reopen apps and restore window placement at login, with saving frozen
  during logout and shutdown.
- Debug logging, including the caller of window moves and resizes.
