# GNOME Extensions

GNOME Shell extensions for multi-monitor setups.

| Extension | What it does |
|---|---|
| [Per-Monitor Desktops](per-monitor-desktops@cmortuus.github.io/README.md) | Independent desktops (workspaces) on each monitor. The workspace hotkeys switch only the monitor under the mouse cursor. Also reopens your apps and puts their windows back at login. |

Extras that aren't extensions:

| File | What it does |
|---|---|
| [extras/portal-restart-after-session.service](extras/README.md) | Fixes apps (Brave, Electron apps) coming up in light mode after logging out and back in. |

## Requirements

- GNOME Shell **50** (developed and tested on Ubuntu with Wayland). Older
  versions aren't supported: the extension uses window APIs that changed in
  GNOME 49–50.
- Two or more monitors make Per-Monitor Desktops useful; it still works with
  one.

## Install

### From a release zip

Download the `.zip` from the [Releases](https://github.com/cmortuus/gnome-extensions/releases)
page, then:

```bash
gnome-extensions install --force per-monitor-desktops@cmortuus.github.io.shell-extension.zip
```

Log out and back in (on Wayland, GNOME only finds new extensions at login),
then:

```bash
gnome-extensions enable per-monitor-desktops@cmortuus.github.io
```

### From source

```bash
git clone https://github.com/cmortuus/gnome-extensions.git
cd gnome-extensions
./install.sh
```

`install.sh` compiles the settings schemas and **links** each extension into
`~/.local/share/gnome-shell/extensions/`, so `git pull` updates it (changes
load at your next login). Then log out, log back in, and enable it as above.

`install.sh` options:

| Command | What it does |
|---|---|
| `./install.sh` | Link the extensions into your extensions folder |
| `./install.sh --copy` | Copy them instead of linking |
| `./install.sh --uninstall` | Disable and remove them |
| `./install.sh --pack` | Build installable zips into `dist/` |

You can also use the **Extensions** app or **Extension Manager** to turn the
extension on and off and open its settings.

## Uninstall

```bash
./install.sh --uninstall
```

or `gnome-extensions uninstall per-monitor-desktops@cmortuus.github.io`.
Disabling the extension restores your previous workspace settings.

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[GPL-2.0-or-later](LICENSE), like GNOME Shell itself.
