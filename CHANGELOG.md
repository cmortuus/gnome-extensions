# Changelog

## Per-Monitor Desktops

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
