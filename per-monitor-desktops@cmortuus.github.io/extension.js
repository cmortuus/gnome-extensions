// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 cmortuus

// Per-Monitor Desktops
//
// GNOME only has global workspaces: switching changes every monitor at once.
// This extension fakes independent desktops per monitor while still using
// real GNOME workspaces underneath.
//
// How it works: for every monitor we keep a label table
//     labels[monitor][realWorkspaceIndex] = virtualDesktopIndex
// What a monitor currently shows is labels[monitor][activeRealWorkspace].
// To switch the monitor under the cursor to desktop V, we find the real
// workspace R that holds V on that monitor, and for every *other* monitor we
// swap its windows between the active workspace and R (and swap the labels).
// Then we activate R. The cursor monitor changes; the others look untouched.
//
// Workspace switches we did not start (Alt+Tab or a dock click onto a window
// on a hidden desktop, an app raising itself, overview clicks) get the same
// swap applied right after, so they also only change one monitor.
//
// The Overview gets per-monitor views (overview.js): each monitor's
// thumbnails and workspaces are shown in that monitor's desktop order, and
// clicking one switches only that monitor.
//
// Debug logging: set the 'debug' key, then
//     journalctl --user -f -o cat | grep '\[pmd\]'

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';

import {SessionKeeper} from './session.js';
import {OverviewPatch} from './overview.js';

const MODES = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;

const TARGETS = ['left', 'right', 'up', 'down', 'last',
    ...Array.from({length: 12}, (_, i) => `${i + 1}`)];
const BINDINGS = [
    ...TARGETS.map(t => `switch-to-workspace-${t}`),
    ...TARGETS.filter(t => t !== 'last').map(t => `move-to-workspace-${t}`),
    'move-to-workspace-last',
];

const SKIP_TYPES = [Meta.WindowType.DESKTOP, Meta.WindowType.DOCK];

const TILING_ASSISTANT = 'tiling-assistant@ubuntu.com';
const DOCKS = ['ubuntu-dock@ubuntu.com', 'dash-to-dock@micxgx.gmail.com'];
// Desktop Icons NG refocuses the top window after every workspace switch.
// If that window has just been moved to another workspace, the focus call
// switches workspace again. It never means to switch, so we undo those.
const DING_FILE = 'ding@rastersoft.com/';

const HOOKED_METHODS = ['move_resize_frame', 'move_frame', 'maximize', 'unmaximize',
    'set_maximize_flags', 'set_unmaximize_flags', 'make_fullscreen', 'unmake_fullscreen',
    'change_workspace', 'change_workspace_by_index', 'move_to_monitor', 'activate',
    'activate_with_workspace', 'raise'];

// Drop our own frames and GJS internals from logged stack traces.
function callerStack() {
    return (new Error().stack ?? '').split('\n').slice(2)
        .filter(l => l && !l.includes('per-monitor-desktops@'))
        .slice(0, 6)
        .join(' <- ') || '(no JS caller: mutter, the app, or the user)';
}

export default class PerMonitorDesktops extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._mutter = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this._wmPrefs = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
        this._wsManager = global.workspace_manager;
        this._labels = [];
        this._signals = [];
        this._ourChange = 0;      // >0 while we move windows / activate
        this._pendingFixup = null;
        this._rects = new WeakMap();
        this._tracked = new Set();

        this._applyWorkspaceSettings();
        this._rebuildLabels(true, 'enable');
        this._lastActive = this._wsManager.get_active_workspace_index();

        for (const name of BINDINGS) {
            Main.wm.setCustomKeybindingHandler(name, MODES,
                this._onKeybinding.bind(this));
        }

        // GNOME's slide animation works on real workspaces, so it slides every
        // monitor (showing windows we just swapped) and can go the wrong way.
        // Skip it entirely; _animate() does a per-monitor slide instead.
        this._wsAnim = Main.wm._workspaceAnimation;
        this._wsAnim.animateSwitch = (from, to, dir, onComplete) => onComplete();

        this._connect(this._wsManager, 'notify::n-workspaces', () => this._rebuildLabels(true, 'workspace count changed'));
        this._connect(this._wsManager, 'workspaces-reordered', () => this._rebuildLabels(true, 'workspaces reordered'));
        this._connect(this._wsManager, 'active-workspace-changed', () => this._onActiveChanged());
        this._connect(Main.layoutManager, 'monitors-changed', () => this._rebuildLabels(false, 'monitors changed'));
        this._connect(global.display, 'window-created', (d, w) => this._trackWindow(w));
        this._connect(this._settings, 'changed::num-desktops', () => this._applyWorkspaceSettings());
        this._connect(this._settings, 'changed::show-indicator', () => this._syncIndicator());
        this._connect(this._settings, 'changed::debug', () => this._syncCallHooks());
        this._syncCallHooks();

        // Remember which window a workspace switch is for. Main.activateWindow
        // (overview, dock, Alt+Tab, notifications) switches through
        // Workspace.activate_with_focus(window). The focus can't be used
        // instead: X11 windows, which includes games running through
        // Proton/Wine, take focus a moment after the switch.
        const self = this;
        this._origActivateWithFocus = Meta.Workspace.prototype.activate_with_focus;
        const orig = this._origActivateWithFocus;
        Meta.Workspace.prototype.activate_with_focus = function (window, time) {
            const prev = self._activating;
            self._activating = window;
            try {
                return orig.call(this, window, time);
            } finally {
                self._activating = prev;
            }
        };
        this._connect(Main.extensionManager, 'extension-state-changed', (m, ext) => {
            if (ext.uuid === TILING_ASSISTANT)
                this._syncTilingAssistant();
            if (DOCKS.includes(ext.uuid))
                this._syncDock();
        });
        this._connect(this._settings, 'changed::dock-cycle', () => this._syncDock());
        this._syncTilingAssistant();
        this._syncDock();

        // Fullscreen games (and some other apps) move themselves between
        // monitors. If a window on a hidden desktop does that, it would land
        // on one of the *other* monitor's desktops and seem to vanish.
        this._monitorOf = new WeakMap();
        this._connect(global.display, 'window-entered-monitor', (d, m, w) => this._onWindowMonitorChanged(w));
        this._connect(global.display, 'window-left-monitor', (d, m, w) => this._onWindowMonitorChanged(w));

        for (const actor of global.get_window_actors())
            this._trackWindow(actor.meta_window);

        this._syncIndicator();

        this._overview = new OverviewPatch(this);
        this._overview.enable();

        // Only a real login restores windows, not turning the extension on.
        const isLogin = Main.layoutManager._startingUp;
        this._session = new SessionKeeper(this);
        this._session.enable(isLogin);

        this._log(`enabled (${isLogin ? 'at login' : 'mid-session'}), ${this._wsManager.n_workspaces} workspaces, ` +
            `${Main.layoutManager.monitors.length} monitors`);
    }

    disable() {
        this._overview?.disable();
        this._overview = null;
        this._session?.destroy();
        this._session = null;
        this._finishAnimation();
        this._cancelFixup();
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        for (const w of this._tracked)
            w.disconnectObject(this);
        this._tracked = null;
        for (const [name, orig] of this._hooks ?? [])
            Meta.Window.prototype[name] = orig;
        this._hooks = null;
        if (this._origActivateWithFocus) {
            Meta.Workspace.prototype.activate_with_focus = this._origActivateWithFocus;
            this._origActivateWithFocus = null;
        }
        this._activating = null;

        if (this._tilingAssistant && this._ourChange > 0)
            this._tilingAssistant._ignoreWsChange = false;
        this._tilingAssistant = null;
        this._unpatchDock();
        this._monitorOf = null;
        this._ourChange = 0;
        delete this._wsAnim.animateSwitch;
        this._wsAnim = null;

        const original = Main.wm._showWorkspaceSwitcher.bind(Main.wm);
        for (const name of BINDINGS)
            Main.wm.setCustomKeybindingHandler(name, MODES, original);

        this._indicator?.destroy();
        this._indicator = null;

        this._restoreWorkspaceSettings();

        this._settings = null;
        this._mutter = null;
        this._wmPrefs = null;
        this._wsManager = null;
        this._labels = null;
    }

    _connect(obj, signal, cb) {
        this._signals.push([obj, obj.connect(signal, cb)]);
    }

    // Bracket every window move / workspace activation we make ourselves.
    // Tiling Assistant untiles a tiled window whenever its workspace changes
    // (meant for when the user moves it), so our behind-the-scenes swaps
    // would snap tiled windows back to their old size. It has its own
    // "ignore workspace changes" flag; set it while we move windows.
    _beginOurChange() {
        if (this._ourChange++ === 0 && this._tilingAssistant) {
            this._taPrevIgnore = this._tilingAssistant._ignoreWsChange;
            this._tilingAssistant._ignoreWsChange = true;
        }
    }

    _endOurChange() {
        if (--this._ourChange === 0 && this._tilingAssistant)
            this._tilingAssistant._ignoreWsChange = this._taPrevIgnore ?? false;
    }

    // Load Tiling Assistant's TilingWindowManager class. The module URL is
    // the one Tiling Assistant imports itself, so GJS hands back the same
    // instance.
    async _syncTilingAssistant() {
        const ext = Main.extensionManager.lookup(TILING_ASSISTANT);
        if (!ext || ext.state !== ExtensionState.ACTIVE) {
            this._tilingAssistant = null;
            return;
        }
        if (this._tilingAssistant)
            return;
        try {
            const uri = ext.dir.get_child('src').get_child('extension')
                .get_child('tilingWindowManager.js').get_uri();
            const mod = await import(uri);
            if (this._wsManager && typeof mod.TilingWindowManager?._onWindowWorkspaceChanged === 'function') {
                this._tilingAssistant = mod.TilingWindowManager;
                this._log('Tiling Assistant found: it will ignore our window moves');
            }
        } catch (e) {
            console.warn(`[pmd] could not hook Tiling Assistant: ${e.message}`);
        }
    }

    // --- dock: cycle through an app's windows -------------------------------

    // With the dock's click action set to "Cycle through windows", each click
    // on a focused app goes to its next window. The dock's own version orders
    // windows by most-recently-used and forgets its place after 3 seconds, so
    // slow clicks bounce between the two most recent windows. Replace it with
    // a fixed order: monitors left to right, then desktop, then opening order.
    // Activating a window on a hidden desktop then switches just that
    // window's monitor (via the outside-switch fix-up).
    async _syncDock() {
        const ext = DOCKS.map(u => Main.extensionManager.lookup(u))
            .find(e => e?.state === ExtensionState.ACTIVE);
        if (!ext || !this._settings.get_boolean('dock-cycle')) {
            this._unpatchDock();
            return;
        }
        if (this._dockProto)
            return;
        try {
            const mod = await import(ext.dir.get_child('appIcons.js').get_uri());
            const proto = mod.DockAbstractAppIcon?.prototype;
            if (!this._wsManager || !proto || typeof proto._cycleThroughWindows !== 'function')
                return;
            const self = this;
            this._dockProto = proto;
            this._dockOrig = proto._cycleThroughWindows;
            proto._cycleThroughWindows = function (reversed) {
                self._cycleWindows(this.getInterestingWindows(), reversed);
            };
            this._log(`dock found (${ext.uuid}): clicks cycle windows in a fixed order`);
        } catch (e) {
            console.warn(`[pmd] could not hook the dock: ${e.message}`);
        }
    }

    _unpatchDock() {
        if (this._dockProto) {
            this._dockProto._cycleThroughWindows = this._dockOrig;
            this._dockProto = null;
            this._dockOrig = null;
        }
    }

    _cycleWindows(windows, reversed) {
        if (!windows?.length)
            return;
        const monitors = Main.layoutManager.monitors;
        const active = this._wsManager.get_active_workspace_index();
        const key = w => {
            const m = w.get_monitor();
            const ws = w.is_on_all_workspaces() ? active : w.get_workspace()?.index() ?? active;
            return [monitors[m]?.x ?? 0, monitors[m]?.y ?? 0,
                this._labels[m]?.[ws] ?? ws, w.get_stable_sequence()];
        };
        const sorted = windows.slice().sort((a, b) => {
            const ka = key(a), kb = key(b);
            for (let i = 0; i < ka.length; i++) {
                if (ka[i] !== kb[i])
                    return ka[i] - kb[i];
            }
            return 0;
        });
        const current = sorted.indexOf(global.display.focus_window);
        const n = sorted.length;
        const next = current < 0 ? 0 : (current + (reversed ? n - 1 : 1)) % n;
        this._log(`DOCK cycle ${next + 1}/${n}: ${this._describe(sorted[next])}`);
        Main.activateWindow(sorted[next]);
    }

    // --- windows that move themselves to another monitor --------------------

    _onWindowMonitorChanged(w) {
        if (!this._monitorOf || !this._tracked?.has(w))
            return;
        const prev = this._monitorOf.get(w);
        const now = w.get_monitor();
        if (prev === undefined || prev === now || now < 0) {
            this._monitorOf.set(w, now);
            return;
        }
        const ws = w.get_workspace();
        const hidden = ws && !ws.active && !w.is_on_all_workspaces();
        if (this._ourChange || !hidden || prev >= Main.layoutManager.monitors.length) {
            // Visible windows can be dragged between monitors; that's fine.
            this._monitorOf.set(w, now);
            return;
        }
        this._pendingMoveBack ??= new WeakSet();
        if (this._pendingMoveBack.has(w))
            return;
        this._pendingMoveBack.add(w);
        this._log(`window on a hidden desktop moved itself mon${prev} -> mon${now}, ` +
            `moving it back: ${this._describe(w)}`);
        // Not from inside the window's own move; do it right after. (The
        // window is hidden, so a redraw-based later might not run soon.)
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._pendingMoveBack?.delete(w);
            if (this._tracked?.has(w) && w.get_monitor() !== prev &&
                prev < Main.layoutManager.monitors.length) {
                this._beginOurChange();
                try {
                    w.move_to_monitor(prev);
                } finally {
                    this._endOurChange();
                }
                this._monitorOf?.set(w, w.get_monitor());
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // --- logging ------------------------------------------------------------

    _debug() {
        return this._settings?.get_boolean('debug');
    }

    _log(msg) {
        if (this._debug())
            console.log(`[pmd] ${msg}`);
    }

    _describe(w) {
        if (!w)
            return 'none';
        const r = w.get_frame_rect();
        const ws = w.is_on_all_workspaces() ? 'all' : w.get_workspace()?.index();
        return `"${w.title}" (${w.get_wm_class()}) mon${w.get_monitor()} ws${ws} ` +
            `${r.width}x${r.height}+${r.x}+${r.y}`;
    }

    _labelsText() {
        return this._labels.map((row, m) => `mon${m}=[${row.map(v => v + 1).join(',')}]`).join(' ');
    }

    // Log window resizes and workspace moves we did not cause, with the JS
    // stack, so another extension doing it shows up by file name.
    _trackWindow(w) {
        if (!w || this._tracked.has(w))
            return;
        this._tracked.add(w);
        this._rects.set(w, w.get_frame_rect());
        this._monitorOf?.set(w, w.get_monitor());
        this._session?.markDirty();
        w.connectObject(
            'position-changed', () => {
                this._session?.markDirty();
                // window-entered-monitor isn't sent for hidden windows.
                this._onWindowMonitorChanged(w);
            },
            'notify::minimized', () => {
                this._session?.markDirty();
                if (this._debug() && w.get_window_type() === Meta.WindowType.NORMAL) {
                    this._log(`${w.minimized ? 'MINIMIZED' : 'UNMINIMIZED'} ${this._describe(w)}` +
                        `${this._ourChange ? ' [during our switch]' : ''}`);
                }
            },
            'notify::title', () => this._session?.markDirty(),
            'size-changed', () => {
                this._session?.markDirty();
                const old = this._rects.get(w);
                const r = w.get_frame_rect();
                this._rects.set(w, r);
                if (!this._debug() || (old && old.width === r.width && old.height === r.height))
                    return;
                // On Wayland this fires after the app acks the new size, so
                // the caller shows up in a CALL line logged just before.
                this._log(`RESIZE ${old ? `${old.width}x${old.height} -> ` : ''}${this._describe(w)}` +
                    `${this._ourChange ? ' [during our switch]' : ''}`);
            },
            'workspace-changed', () => {
                this._session?.markDirty();
                if (!this._ourChange && this._debug() && w.title &&
                    [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG].includes(w.get_window_type()))
                    this._log(`EXTERNAL workspace move: ${this._describe(w)} via ${callerStack()}`);
            },
            'unmanaged', () => {
                this._session?.markDirty();
                this._tracked?.delete(w);
                w.disconnectObject(this);
            },
            this);
    }

    // While debugging, wrap Meta.Window's move/resize/workspace methods so a
    // call from any other extension (or GNOME's JS) is logged with its stack.
    _syncCallHooks() {
        const want = this._debug();
        if (want && !this._hooks) {
            this._hooks = [];
            const self = this;
            const fmt = a => a instanceof Meta.Workspace ? `ws${a.index()}` : String(a);
            for (const name of HOOKED_METHODS) {
                const orig = Meta.Window.prototype[name];
                if (typeof orig !== 'function')
                    continue;
                Meta.Window.prototype[name] = function (...args) {
                    const stack = callerStack();
                    // Skip our own calls, but not another extension reacting
                    // to them (its frames are file:// URLs).
                    if (!self._ourChange || stack.includes('file://')) {
                        self._log(`CALL ${name}(${args.map(fmt).join(', ')}) on ` +
                            `${self._describe(this)} from ${stack}` +
                            `${self._ourChange ? ' [during our switch]' : ''}`);
                    }
                    return orig.apply(this, args);
                };
                this._hooks.push([name, orig]);
            }
        } else if (!want && this._hooks) {
            for (const [name, orig] of this._hooks)
                Meta.Window.prototype[name] = orig;
            this._hooks = null;
        }
    }

    // --- workspace settings -------------------------------------------------

    // Per-monitor desktops need a fixed number of workspaces that span all
    // monitors. Save the user's values once so disable() can put them back.
    _applyWorkspaceSettings() {
        if (!this._settings.get_string('saved-state')) {
            this._settings.set_string('saved-state', JSON.stringify({
                dynamic: this._mutter.get_boolean('dynamic-workspaces'),
                primaryOnly: this._mutter.get_boolean('workspaces-only-on-primary'),
                num: this._wmPrefs.get_int('num-workspaces'),
            }));
        }
        this._mutter.set_boolean('dynamic-workspaces', false);
        this._mutter.set_boolean('workspaces-only-on-primary', false);
        this._wmPrefs.set_int('num-workspaces', this._settings.get_int('num-desktops'));
    }

    _restoreWorkspaceSettings() {
        const raw = this._settings.get_string('saved-state');
        if (!raw)
            return;
        try {
            const s = JSON.parse(raw);
            this._wmPrefs.set_int('num-workspaces', s.num);
            this._mutter.set_boolean('workspaces-only-on-primary', s.primaryOnly);
            this._mutter.set_boolean('dynamic-workspaces', s.dynamic);
        } catch (e) {
            console.error(`[pmd] could not restore settings: ${e}`);
        }
        this._settings.set_string('saved-state', '');
    }

    // --- label table --------------------------------------------------------

    // reset=true: workspace count changed, start every monitor at identity.
    // reset=false: monitor count changed, keep rows for surviving monitors.
    _rebuildLabels(reset, why) {
        const n = this._wsManager.n_workspaces;
        const nMonitors = Main.layoutManager.monitors.length;
        const identity = () => Array.from({length: n}, (_, i) => i);
        const labels = [];
        for (let m = 0; m < nMonitors; m++) {
            const old = this._labels[m];
            labels.push(!reset && old && old.length === n ? old : identity());
        }
        this._labels = labels;
        this._lastActive = this._wsManager.get_active_workspace_index();
        this._log(`labels rebuilt (${why}): ${n} workspaces, ${nMonitors} monitors, ${this._labelsText()}`);
        this._updateIndicator();
    }

    _currentDesktop(monitor) {
        return this._labels[monitor][this._wsManager.get_active_workspace_index()];
    }

    // --- keybindings --------------------------------------------------------

    _onKeybinding(display, window, event, binding) {
        if (!Main.sessionMode.hasWorkspaces)
            return;
        this._runFixupNow();

        const [action,,, target] = binding.get_name().split('-');
        const isMove = action === 'move';
        const cursorMonitor = display.get_current_monitor();
        this._log(`KEY ${binding.get_name()} cursor on mon${cursorMonitor}, ` +
            `focus ${this._describe(window ?? display.focus_window)}`);

        if (isMove && (!window || window.is_always_on_all_workspaces()))
            return;

        const monitor = isMove ? window.get_monitor() : cursorMonitor;
        if (!this._labels[monitor])
            return;

        const n = this._wsManager.n_workspaces;
        const current = this._currentDesktop(monitor);
        let desktop;
        if (target === 'last')
            desktop = n - 1;
        else if (target === 'left' || target === 'up')
            desktop = current - 1;
        else if (target === 'right' || target === 'down')
            desktop = current + 1;
        else
            desktop = parseInt(target, 10) - 1;

        if (!(desktop >= 0 && desktop < n)) {
            this._log(`  ignored: desktop ${desktop + 1} out of range`);
            return;
        }

        if (isMove)
            this._moveWindow(window, desktop);
        else
            this._switchMonitor(monitor, desktop, null);
    }

    // --- core ---------------------------------------------------------------

    _switchMonitor(monitor, desktop, focusWindow) {
        const active = this._wsManager.get_active_workspace_index();
        const target = this._labels[monitor].indexOf(desktop);
        this._log(`SWITCH mon${monitor} desktop ${this._labels[monitor][active] + 1} -> ${desktop + 1} ` +
            `(real ws${active} -> ws${target}) before: ${this._labelsText()}`);

        if (target >= 0 && target !== active) {
            const wsActive = this._wsManager.get_workspace_by_index(active);
            const wsTarget = this._wsManager.get_workspace_by_index(target);
            const animate = this._settings.get_boolean('animate') && !Main.overview.visible;
            const current = this._labels[monitor][active];

            this._finishAnimation();
            const fromActors = animate
                ? this._visibleActors(wsActive, monitor, focusWindow) : [];

            this._beginOurChange();
            try {
                // Keep every other monitor visually unchanged.
                this._swapOtherMonitors(monitor, active, target);
                this._activate(wsTarget,
                    focusWindow ?? this._topWindow(wsTarget, monitor));
            } finally {
                this._endOurChange();
            }
            this._lastActive = target;

            if (animate) {
                this._animate(monitor, fromActors,
                    this._visibleActors(wsTarget, monitor, focusWindow),
                    focusWindow, desktop > current ? 1 : -1);
            }
            this._log(`  after: ${this._labelsText()}`);
        }

        this._updateIndicator();
        this._session?.markDirty();
        this._showOsd(monitor, desktop);
    }

    _swapOtherMonitors(monitor, a, b) {
        const wsA = this._wsManager.get_workspace_by_index(a);
        const wsB = this._wsManager.get_workspace_by_index(b);
        for (let m = 0; m < this._labels.length; m++) {
            if (m === monitor)
                continue;
            this._swapWindows(m, wsA, wsB);
            const row = this._labels[m];
            [row[a], row[b]] = [row[b], row[a]];
        }
    }

    // A real workspace switch we did not start. Run before the next frame is
    // drawn (so nothing flickers) and after mutter has set focus, so we can
    // tell which monitor the switch was for.
    _onActiveChanged() {
        const to = this._wsManager.get_active_workspace_index();
        const from = this._lastActive;
        this._lastActive = to;
        this._updateIndicator();
        if (this._ourChange || from === to || from >= this._wsManager.n_workspaces)
            return;

        const stack = callerStack();
        const spurious = stack.includes(DING_FILE);
        this._log(`EXTERNAL workspace switch ws${from} -> ws${to}, via ${stack}` +
            `${spurious ? ' -> undoing (Desktop Icons refocus, not a real switch)' : ''}`);
        this._cancelFixup();
        const target = this._activating;
        const run = spurious
            ? () => this._undoSwitch(from, to)
            : () => this._fixupExternal(from, to, target);
        const laters = global.compositor.get_laters();
        const id = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._pendingFixup = null;
            run();
            return GLib.SOURCE_REMOVE;
        });
        this._pendingFixup = {id, run};
    }

    _cancelFixup() {
        if (this._pendingFixup) {
            global.compositor.get_laters().remove(this._pendingFixup.id);
            this._pendingFixup = null;
        }
    }

    _runFixupNow() {
        const p = this._pendingFixup;
        if (p) {
            this._cancelFixup();
            p.run();
        }
    }

    _fixupExternal(from, to, target = null) {
        if (this._wsManager.get_active_workspace_index() !== to)
            return; // already switched again; that switch has its own fix-up
        const wsTo = this._wsManager.get_workspace_by_index(to);
        const usable = w => w && !w.is_on_all_workspaces() &&
            w.located_on_workspace(wsTo) && !SKIP_TYPES.includes(w.get_window_type());
        // Which monitor was this switch for? The window being activated if we
        // know it, else (in the Overview) the one under the cursor, where the
        // click was, else the focused window, else the cursor again.
        const focus = global.display.focus_window;
        let monitor, why;
        if (usable(target)) {
            monitor = target.get_monitor();
            why = `activated window ${this._describe(target)}`;
        } else if (Main.overview.visible) {
            monitor = global.display.get_current_monitor();
            why = 'cursor, in the Overview';
        } else if (usable(focus)) {
            monitor = focus.get_monitor();
            why = 'focused window';
        } else {
            monitor = global.display.get_current_monitor();
            why = 'cursor';
        }
        if (!this._labels[monitor])
            return;

        this._log(`  fix-up: keeping only mon${monitor} switched ` +
            `(${why}), focus ${this._describe(focus)}, ` +
            `before: ${this._labelsText()}`);

        const animate = this._settings.get_boolean('animate') && !Main.overview.visible;
        const wsFrom = this._wsManager.get_workspace_by_index(from);
        this._finishAnimation();
        this._beginOurChange();
        try {
            this._swapOtherMonitors(monitor, from, to);
        } finally {
            this._endOurChange();
        }
        const row = this._labels[monitor];
        if (animate) {
            this._animate(monitor,
                this._visibleActors(wsFrom, monitor, null),
                this._visibleActors(wsTo, monitor, null),
                null, row[to] > row[from] ? 1 : -1);
        }
        this._log(`  after: ${this._labelsText()}`);
        this._updateIndicator();
        this._session?.markDirty();
        this._showOsd(monitor, row[to]);
    }

    // Put the previous workspace back, focusing the top window on the
    // cursor's monitor, as if the switch never happened.
    _undoSwitch(from, to) {
        if (this._wsManager.get_active_workspace_index() !== to)
            return;
        const ws = this._wsManager.get_workspace_by_index(from);
        if (!ws)
            return;
        const monitor = global.display.get_current_monitor();
        this._beginOurChange();
        try {
            this._activate(ws, this._topWindow(ws, monitor));
        } finally {
            this._endOurChange();
        }
        this._lastActive = from;
        this._updateIndicator();
        this._log(`  undone: back on ws${from}`);
    }

    _moveWindow(window, desktop) {
        const monitor = window.get_monitor();
        const target = this._labels[monitor].indexOf(desktop);
        this._log(`MOVE ${this._describe(window)} to desktop ${desktop + 1} (ws${target})`);
        if (target < 0 || target === this._wsManager.get_active_workspace_index())
            return;
        this._beginOurChange();
        try {
            window.change_workspace(this._wsManager.get_workspace_by_index(target));
        } finally {
            this._endOurChange();
        }
        // Follow the window, like GNOME does.
        this._switchMonitor(monitor, desktop, window);
    }

    _isMovable(window, monitor) {
        return !window.is_on_all_workspaces() &&
            !SKIP_TYPES.includes(window.get_window_type()) &&
            window.get_monitor() === monitor;
    }

    _swapWindows(monitor, wsA, wsB) {
        const a = wsA.list_windows().filter(w => this._isMovable(w, monitor));
        const b = wsB.list_windows().filter(w => this._isMovable(w, monitor));
        if (this._debug() && (a.length || b.length)) {
            this._log(`  mon${monitor}: ws${wsA.index()}->ws${wsB.index()}: ` +
                `${a.map(w => `"${w.title}"`).join(', ') || '-'}; ` +
                `ws${wsB.index()}->ws${wsA.index()}: ${b.map(w => `"${w.title}"`).join(', ') || '-'}`);
        }
        a.forEach(w => w.change_workspace(wsB));
        b.forEach(w => w.change_workspace(wsA));
    }

    _topWindow(ws, monitor) {
        const candidates = ws.list_windows().filter(w =>
            this._isMovable(w, monitor) && !w.minimized && !w.skip_taskbar);
        const sorted = global.display.sort_windows_by_stacking(candidates);
        return sorted.length ? sorted[sorted.length - 1] : null;
    }

    _activate(ws, focusWindow) {
        const time = global.get_current_time();
        if (focusWindow)
            ws.activate_with_focus(focusWindow, time);
        else
            ws.activate(time);
    }

    _showOsd(monitor, desktop) {
        if (this._settings.get_boolean('show-osd') && !Main.overview.visible) {
            Main.osdWindowManager.showOne(monitor,
                Gio.ThemedIcon.new('video-display-symbolic'),
                `Desktop ${desktop + 1}`, undefined, undefined);
        }
    }

    // --- per-monitor slide animation ----------------------------------------

    _visibleActors(ws, monitor, exclude) {
        const wins = ws.list_windows().filter(w =>
            w !== exclude && this._isMovable(w, monitor) && !w.minimized);
        return global.display.sort_windows_by_stacking(wins)
            .map(w => w.get_compositor_private())
            .filter(a => a);
    }

    // Slide clones of the old and new windows across the one monitor, over
    // the static wallpaper. Other monitors are not touched.
    _animate(monitor, fromActors, toActors, movingWindow, dir) {
        const geom = Main.layoutManager.monitors[monitor];
        if (!geom)
            return;

        const overlay = new Clutter.Actor({
            x: geom.x, y: geom.y, width: geom.width, height: geom.height,
            clip_to_allocation: true,
        });
        const container = new Clutter.Actor();
        overlay.add_child(container);

        const distance = geom.width + 32;
        const addClones = (actors, parent, offset) => {
            for (const a of actors) {
                parent.add_child(new Clutter.Clone({
                    source: a,
                    x: a.x - geom.x + offset,
                    y: a.y - geom.y,
                }));
            }
        };
        addClones(fromActors, container, 0);
        addClones(toActors, container, dir * distance);
        const movingActor = movingWindow?.get_compositor_private();
        if (movingActor)
            addClones([movingActor], overlay, 0); // stays put, on top

        // The new windows are already really shown; hide them under the
        // overlay until the slide ends. Clones ignore their source's opacity.
        const hidden = [...toActors, ...(movingActor ? [movingActor] : [])];
        for (const a of hidden) {
            a.opacity = 0;
            a.connectObject('destroy', () => {
                hidden.splice(hidden.indexOf(a), 1);
            }, overlay);
        }

        Main.uiGroup.insert_child_above(overlay, global.window_group);

        const finish = () => {
            if (this._anim !== anim)
                return;
            this._anim = null;
            for (const a of hidden) {
                a.disconnectObject(overlay);
                a.opacity = 255;
            }
            overlay.destroy();
        };
        const anim = {finish};
        this._anim = anim;

        container.ease({
            x: -dir * distance,
            duration: 250,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: finish,
        });
    }

    _finishAnimation() {
        this._anim?.finish();
    }

    // --- top bar indicator --------------------------------------------------

    _syncIndicator() {
        const want = this._settings.get_boolean('show-indicator');
        if (want && !this._indicator) {
            this._indicator = new PanelMenu.Button(0.0, 'Per-Monitor Desktops', true);
            this._indicatorLabel = new St.Label({
                text: '',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._indicator.add_child(this._indicatorLabel);
            Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'left');
            this._updateIndicator();
        } else if (!want && this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    _updateIndicator() {
        this._overview?.sync();
        if (!this._indicator || !this._labels)
            return;
        const monitors = Main.layoutManager.monitors;
        const order = monitors.map((_, i) => i)
            .sort((a, b) => monitors[a].x - monitors[b].x || monitors[a].y - monitors[b].y);
        this._indicatorLabel.text = order
            .filter(m => this._labels[m])
            .map(m => `${this._currentDesktop(m) + 1}`)
            .join('  │  ');
    }
}
