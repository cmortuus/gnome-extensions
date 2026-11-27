// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 cmortuus

// Session restore: reopen apps at login and put their windows back on the
// same monitor, desktop, position and size (maximized/minimized too).
//
// Saving: the open windows are written to
//     ~/.local/state/per-monitor-desktops/session.json
// a couple of seconds after anything changes. When a logout, restart or
// shutdown starts, saving is frozen first, so the apps closing during
// shutdown don't overwrite the list. We learn about that from gnome-session
// (by registering as a session client) and from logind (PrepareForShutdown).
//
// Restoring: at login, each saved app is launched once (unless it is already
// running, e.g. from autostart). As windows appear they are matched to saved
// records of the same app (same title first) and placed. Apps that open
// fewer windows than were saved get extra "new window" requests if they
// support it. Only apps with a .desktop file can be relaunched, and what is
// *inside* a window (tabs, documents) is up to the app itself.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SAVE_DELAY_S = 2;
const START_DELAY_MS = 3000;     // let autostart apps open first
const EXTRA_WINDOWS_DELAY_S = 10;
const RESTORE_WINDOW_S = 90;     // stop matching new windows after this

export class SessionKeeper {
    constructor(ext) {
        this._ext = ext;
        this._settings = ext._settings;
        this._dir = GLib.build_filenamev([GLib.get_user_state_dir(), 'per-monitor-desktops']);
        this._path = GLib.build_filenamev([this._dir, 'session.json']);
        this._frozen = false;
        this._hold = false;       // at login: don't save until restore has read the file
        this._saveId = 0;
        this._pending = null;     // records waiting for a window during restore
        this._normalRects = new WeakMap();
        this._restored = new WeakSet();
        this._timeouts = new Set();
    }

    enable(isLogin) {
        this._registerSessionClient();
        this._logindSub = Gio.DBus.system.signal_subscribe(
            'org.freedesktop.login1', 'org.freedesktop.login1.Manager',
            'PrepareForShutdown', '/org/freedesktop/login1', null,
            Gio.DBusSignalFlags.NONE,
            (c, s, p, i, sig, params) => {
                const [starting] = params.deep_unpack();
                this._ext._log(`logind PrepareForShutdown(${starting})`);
                this._setFrozen(starting);
            });

        if (!isLogin) {
            this._ext._log('session: enabled mid-session, not restoring');
            this.markDirty();
            return;
        }
        if (!this._settings.get_boolean('restore-session')) {
            this._ext._log('session: restore turned off');
            this.markDirty();
            return;
        }

        this._hold = true;
        const start = () => this._later(START_DELAY_MS, () => this._startRestore());
        if (Main.layoutManager._startingUp) {
            this._startupId = Main.layoutManager.connect('startup-complete', () => {
                Main.layoutManager.disconnect(this._startupId);
                this._startupId = 0;
                start();
            });
        } else {
            start();
        }
    }

    destroy() {
        if (!this._frozen)
            this._saveNow('extension disabled');
        if (this._startupId)
            Main.layoutManager.disconnect(this._startupId);
        if (this._saveId)
            GLib.source_remove(this._saveId);
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
        this._endRestore();
        if (this._logindSub)
            Gio.DBus.system.signal_unsubscribe(this._logindSub);
        this._unregisterSessionClient();
        this._ext = null;
    }

    _later(ms, cb) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(id);
            cb();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    // --- freezing around logout / shutdown ----------------------------------

    _setFrozen(frozen) {
        if (frozen && !this._frozen)
            this._saveNow('session ending');
        this._frozen = frozen;
        this._ext?._log(`session: saving ${frozen ? 'frozen' : 'resumed'}`);
    }

    _registerSessionClient() {
        Gio.DBus.session.call(
            'org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'RegisterClient',
            new GLib.Variant('(ss)', ['per-monitor-desktops', '']),
            new GLib.VariantType('(o)'), Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    [this._clientPath] = conn.call_finish(res).deep_unpack();
                } catch (e) {
                    console.warn(`[pmd] could not register with gnome-session: ${e.message}`);
                    return;
                }
                if (!this._ext) { // disabled meanwhile
                    this._unregisterSessionClient();
                    return;
                }
                this._ext._log(`session: registered as ${this._clientPath}`);
                this._clientSub = Gio.DBus.session.signal_subscribe(
                    'org.gnome.SessionManager', 'org.gnome.SessionManager.ClientPrivate',
                    null, this._clientPath, null, Gio.DBusSignalFlags.NONE,
                    (c, s, p, i, signal) => this._onSessionSignal(signal));
            });
    }

    _onSessionSignal(signal) {
        this._ext?._log(`gnome-session ${signal}`);
        switch (signal) {
        case 'QueryEndSession':
        case 'EndSession':
            this._setFrozen(true);
            this._respond();
            break;
        case 'CancelEndSession':
            this._setFrozen(false);
            break;
        case 'Stop':
            this._setFrozen(true);
            break;
        }
    }

    _respond() {
        if (!this._clientPath)
            return;
        Gio.DBus.session.call(
            'org.gnome.SessionManager', this._clientPath,
            'org.gnome.SessionManager.ClientPrivate', 'EndSessionResponse',
            new GLib.Variant('(bs)', [true, '']),
            null, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    _unregisterSessionClient() {
        if (this._clientSub)
            Gio.DBus.session.signal_unsubscribe(this._clientSub);
        this._clientSub = 0;
        if (!this._clientPath)
            return;
        Gio.DBus.session.call(
            'org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'UnregisterClient',
            new GLib.Variant('(o)', [this._clientPath]),
            null, Gio.DBusCallFlags.NONE, -1, null, null);
        this._clientPath = null;
    }

    // --- saving -------------------------------------------------------------

    markDirty() {
        if (this._frozen || this._hold || this._saveId || !this._ext)
            return;
        this._saveId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, SAVE_DELAY_S, () => {
            this._saveId = 0;
            this._saveNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Accepts "org.gnome.Nautilus" or "org.gnome.Nautilus.desktop".
    _isExcluded(appId) {
        const exclude = this._settings.get_strv('restore-exclude');
        return exclude.includes(appId) || exclude.includes(appId.replace(/\.desktop$/, ''));
    }

    _appFor(win) {
        const app = Shell.WindowTracker.get_default().get_window_app(win);
        return app?.get_app_info() ? app : null;
    }

    _isRestorable(win) {
        return win.get_window_type() === Meta.WindowType.NORMAL &&
            !win.skip_taskbar && !win.get_transient_for() && this._appFor(win);
    }

    _record(win) {
        const ext = this._ext;
        const m = win.get_monitor();
        const geo = Main.layoutManager.monitors[m];
        const maximized = win.is_maximized();
        const fullscreen = win.is_fullscreen();
        // Remember the un-maximized size, relative to the monitor it was on.
        const cur = win.get_frame_rect();
        const relative = {x: cur.x - geo.x, y: cur.y - geo.y, width: cur.width, height: cur.height};
        if (!maximized && !fullscreen)
            this._normalRects.set(win, relative);
        const rect = this._normalRects.get(win) ?? relative;
        const sticky = win.is_on_all_workspaces();
        const ws = sticky ? -1 : win.get_workspace()?.index() ?? 0;
        return {
            app: this._appFor(win).get_id(),
            wmClass: win.get_wm_class(),
            title: win.title,
            monitor: m,
            monitorGeometry: {x: geo.x, y: geo.y, width: geo.width, height: geo.height},
            desktop: sticky ? -1 : ext._labels[m]?.[ws] ?? ws,
            rect,
            maximized, fullscreen, sticky,
            minimized: win.minimized,
        };
    }

    _saveNow(why = '') {
        if (this._frozen || this._hold || !this._ext)
            return;
        const wins = global.display.sort_windows_by_stacking(
            global.get_window_actors().map(a => a.meta_window)
                .filter(w => this._isRestorable(w)));
        const windows = wins.map(w => this._record(w))
            .filter(r => !this._isExcluded(r.app));
        // While restoring, keep records whose window has not appeared yet.
        if (this._pending)
            windows.push(...this._pending);

        const data = {version: 1, saved: new Date().toISOString(), windows};
        try {
            GLib.mkdir_with_parents(this._dir, 0o700);
            Gio.File.new_for_path(this._path).replace_contents(
                new TextEncoder().encode(JSON.stringify(data, null, 1)),
                null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.error(`[pmd] could not save session: ${e.message}`);
            return;
        }
        this._ext._log(`session: saved ${windows.length} windows${why ? ` (${why})` : ''}`);
    }

    // --- restoring ----------------------------------------------------------

    _load() {
        try {
            const [, bytes] = Gio.File.new_for_path(this._path).load_contents(null);
            const data = JSON.parse(new TextDecoder().decode(bytes));
            return Array.isArray(data.windows) ? data.windows : [];
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.error(`[pmd] could not read saved session: ${e.message}`);
            return [];
        }
    }

    _startRestore() {
        const records = this._load().filter(r => r.app && !this._isExcluded(r.app));
        this._hold = false;
        this._ext._log(`session: restoring ${records.length} windows`);
        if (!records.length) {
            this.markDirty();
            return;
        }
        this._pending = records;

        this._createdId = global.display.connect('window-created',
            (d, win) => this._whenReady(win));

        // Windows that already exist (autostart, or apps that were quick).
        for (const actor of global.get_window_actors())
            this._tryMatch(actor.meta_window);

        const appSystem = Shell.AppSystem.get_default();
        const counts = new Map();
        for (const r of records)
            counts.set(r.app, (counts.get(r.app) ?? 0) + 1);

        for (const [id, count] of counts) {
            const app = appSystem.lookup_app(id);
            if (!app) {
                this._ext._log(`session: app ${id} not installed any more`);
                this._pending = this._pending.filter(r => r.app !== id);
                continue;
            }
            if (app.get_n_windows() === 0) {
                this._ext._log(`session: launching ${id}`);
                try {
                    app.launch(0, -1, Shell.AppLaunchGpu.APP_PREF);
                } catch (e) {
                    console.error(`[pmd] could not launch ${id}: ${e.message}`);
                }
            }
            if (count > 1)
                this._later(EXTRA_WINDOWS_DELAY_S * 1000, () => this._openExtraWindows(app));
        }

        this._later(RESTORE_WINDOW_S * 1000, () => {
            if (this._pending?.length)
                this._ext._log(`session: gave up on ${this._pending.length} windows that never appeared`);
            this._endRestore();
            this.markDirty();
        });
    }

    // Apps that only open one window per launch (terminals, editors) get
    // asked for more; apps that restore their own windows (browsers) will
    // already have them by now.
    _openExtraWindows(app) {
        if (!this._pending)
            return;
        const missing = this._pending.filter(r => r.app === app.get_id()).length;
        if (!missing || !app.can_open_new_window())
            return;
        this._ext._log(`session: opening ${missing} more window(s) of ${app.get_id()}`);
        for (let i = 0; i < missing; i++)
            app.open_new_window(-1);
    }

    _endRestore() {
        if (this._createdId)
            global.display.disconnect(this._createdId);
        this._createdId = 0;
        this._pending = null;
    }

    // Place after the first frame, when the app's id is known and mutter has
    // done its own initial placement (which we then override).
    _whenReady(win) {
        const actor = win.get_compositor_private();
        if (!actor) {
            this._later(100, () => this._tryMatch(win));
            return;
        }
        const id = actor.connect('first-frame', () => {
            actor.disconnect(id);
            this._later(150, () => this._tryMatch(win));
        });
    }

    _tryMatch(win) {
        if (!this._pending?.length || !win || win.get_compositor_private() === null)
            return;
        if (!this._isRestorable(win) || this._restored.has(win))
            return;
        const appId = this._appFor(win).get_id();
        const candidates = this._pending.filter(r => r.app === appId);
        if (!candidates.length)
            return;
        const rec = candidates.find(r => r.title === win.title) ?? candidates[0];
        this._pending.splice(this._pending.indexOf(rec), 1);
        this._restored.add(win);
        this._place(win, rec);
        if (!this._pending.length) {
            this._ext._log('session: all windows restored');
            this._endRestore();
            this.markDirty();
        }
    }

    _findMonitor(rec) {
        const monitors = Main.layoutManager.monitors;
        const g = rec.monitorGeometry;
        const same = g && monitors.findIndex(m =>
            m.x === g.x && m.y === g.y && m.width === g.width && m.height === g.height);
        if (same >= 0)
            return same;
        if (rec.monitor < monitors.length)
            return rec.monitor;
        return Main.layoutManager.primaryIndex;
    }

    _place(win, rec) {
        const ext = this._ext;
        const m = this._findMonitor(rec);
        const geo = Main.layoutManager.monitors[m];
        ext._log(`session: placing "${win.title}" (${rec.app}) on mon${m} desktop ${rec.desktop + 1}`);

        ext._beginOurChange();
        try {
            if (win.is_fullscreen())
                win.unmake_fullscreen();
            if (win.is_maximized())
                win.unmaximize();
            if (win.get_monitor() !== m)
                win.move_to_monitor(m);

            if (rec.sticky) {
                win.stick();
            } else {
                const real = ext._labels[m]?.indexOf(rec.desktop) ?? -1;
                if (real >= 0)
                    win.change_workspace_by_index(real, false);
            }

            // Keep it on the monitor even if the monitor got smaller.
            const w = Math.min(rec.rect.width, geo.width);
            const h = Math.min(rec.rect.height, geo.height);
            const x = Math.max(0, Math.min(rec.rect.x, geo.width - w));
            const y = Math.max(0, Math.min(rec.rect.y, geo.height - h));
            win.move_resize_frame(true, geo.x + x, geo.y + y, w, h);

            if (rec.maximized)
                win.maximize();
            if (rec.fullscreen)
                win.make_fullscreen();
            if (rec.minimized)
                win.minimize();
        } catch (e) {
            console.error(`[pmd] could not place "${win.title}": ${e.message}`);
        } finally {
            ext._endOurChange();
        }
    }
}
