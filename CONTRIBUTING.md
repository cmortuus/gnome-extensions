# Contributing

## Reporting a bug

Please include:

- Your GNOME Shell version (`gnome-shell --version`) and whether you're on
  Wayland or X11 (`echo $XDG_SESSION_TYPE`).
- Your monitor layout: how many, and their arrangement.
- Other extensions you have enabled (`gnome-extensions list --enabled`).
- What you did, what you expected, and what happened.
- A debug log. Turn on **Debug logging** in the extension's settings,
  reproduce the problem, then run:

  ```bash
  journalctl --user -b -o cat | grep -F '[pmd]' | tail -100
  ```

  Window titles appear in the log; edit out anything private before posting.

## Pull requests

- Keep to GNOME Shell's JavaScript style: 4-space indents, ES modules, and
  `connectObject` / `disconnectObject` for signals.
- Everything connected or changed in `enable()` must be undone in
  `disable()`.
- Say what you tested and on which GNOME version. A headless shell is fine
  (see the Development section of the extension's README).
- Add a line to [CHANGELOG.md](CHANGELOG.md).

By contributing, you agree to license your work under GPL-2.0-or-later.
