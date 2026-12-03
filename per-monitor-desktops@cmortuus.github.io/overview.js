// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 cmortuus

// Per-monitor Overview.
//
// GNOME's Overview lays out real workspaces in real-index order, scrolled by
// one shared adjustment whose value is the active real workspace. With the
// label table, real workspace R holds a different desktop on every monitor,
// so that order means nothing, and clicking a workspace activated a real
// workspace that the outside-switch fix-up then remapped.
//
// Here every monitor gets its own scroll adjustment in *desktop* space
// (value = that monitor's current desktop), and each monitor's workspace
// views and thumbnails are sorted by that monitor's labels. Clicks, scrolls,
// Page Up/Down and swipes switch only that monitor, through _switchMonitor.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Mtk from 'gi://Mtk';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';

const SWITCH_TIME = 250; // WORKSPACE_SWITCH_TIME in workspacesView.js

export class OverviewPatch {
    constructor(ext) {
        this._ext = ext;
        this._adjs = [];
        this._views = new Set();
        this._boxes = new Set();
        this._patches = [];
    }

    enable() {
        const self = this;
        const ext = this._ext;
        const View = WorkspacesView.WorkspacesView.prototype;
        const Display = WorkspacesView.WorkspacesDisplay.prototype;
        const Box = WorkspaceThumbnail.ThumbnailsBox.prototype;
        const Thumb = WorkspaceThumbnail.WorkspaceThumbnail.prototype;
        const Ws = Workspace.Workspace.prototype;

        // --- big workspace views ---------------------------------------------

        this._patch(View, '_init', orig => function (monitorIndex, controls, scrollAdj, ...rest) {
            orig.call(this, monitorIndex, controls, self.adjFor(monitorIndex) ?? scrollAdj, ...rest);
            self._views.add(this);
            this.connect('destroy', () => self._views.delete(this));
            self._sortView(this);
        });
        this._patch(View, '_updateWorkspaces', orig => function (...args) {
            orig.apply(this, args);
            self._sortView(this);
        });
        // The original looks these up by real index in _workspaces.
        this._patch(View, 'getActiveWorkspace', () => function () {
            return this._workspaces.find(w => w.metaWorkspace?.active);
        });
        this._patch(View, '_updateVisibility', () => function () {
            const current = self._desktop(this._monitorIndex);
            const single = this._fitModeAdjustment.value === WorkspacesView.FitMode.SINGLE;
            this._workspaces.forEach((w, i) => {
                if (this._animating || this._gestureActive || !single)
                    w.show();
                else
                    w.visible = Math.abs(i - current) <= 1;
            });
        });
        this._patch(View, '_scrollToActive', () => function () {
            if (ext._pendingFixup)
                return; // labels are about to change; sync() follows
            this._animating = true;
            this._updateVisibility();
            const adj = this._scrollAdjustment;
            adj.remove_transition('value');
            adj.ease(self._desktop(this._monitorIndex), {
                duration: SWITCH_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                // onStopped: sync() may replace this ease with its own.
                onStopped: () => {
                    this._animating = false;
                    this._updateVisibility();
                },
            });
        });
        // The original activates the real workspace under the adjustment
        // value. Ours only moves when we switch, so just relayout.
        this._patch(View, '_onScrollAdjustmentChanged', () => function () {
            if (!this.has_allocation())
                return;
            this._updateWorkspacesState();
            this.queue_relayout();
        });

        // --- thumbnails ------------------------------------------------------

        this._patch(Box, '_init', orig => function (scrollAdj, monitorIndex, ...rest) {
            orig.call(this, self.adjFor(monitorIndex) ?? scrollAdj, monitorIndex, ...rest);
            self._addBox(this);
        });
        this._patch(Box, 'addThumbnails', orig => function (...args) {
            orig.apply(this, args);
            self._sortBox(this);
        });
        this._patch(Box, '_updateIndicator', () => function () {
            this._animatingIndicator =
                this._scrollAdjustment.value !== self._desktop(this._monitorIndex);
            if (!this._animatingIndicator)
                this._queueUpdateStates();
            this.queue_relayout();
        });
        this._patch(Thumb, 'activate', orig => function (time) {
            if (this.state > WorkspaceThumbnail.ThumbnailState.NORMAL || this.metaWorkspace.active)
                return orig.call(this, time);
            self._switchTo(this.monitorIndex, this.metaWorkspace.index(), 'thumbnail click');
        });

        // A window in a neighbouring workspace: switch to that workspace.
        // (On the current one, the original activates the window.)
        this._patch(Ws, '_onCloneSelected', orig => function (clone, time) {
            if (this._shouldLeaveOverview() || !this.metaWorkspace)
                return orig.call(this, clone, time);
            self._switchTo(this.monitorIndex, this.metaWorkspace.index(), 'window click');
        });

        // --- scroll, Page Up/Down, swipes ------------------------------------

        this._patch(Main.wm, 'handleWorkspaceScroll', orig => function (event) {
            if (!this._canScroll || event.type() !== Clutter.EventType.SCROLL)
                return orig.call(this, event);
            const step = {
                [Clutter.ScrollDirection.UP]: -1,
                [Clutter.ScrollDirection.LEFT]: -1,
                [Clutter.ScrollDirection.DOWN]: 1,
                [Clutter.ScrollDirection.RIGHT]: 1,
            }[event.get_scroll_direction()];
            if (!step)
                return orig.call(this, event);
            self._step(self._monitorAt(event), step, 'scroll');
            this._canScroll = false;
            GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, 150, () => {
                this._canScroll = true;
            }); // SCROLL_TIMEOUT_TIME in windowManager.js
            return Clutter.EVENT_STOP;
        });
        this._patch(Display, '_onKeyPressEvent', orig => function (actor, event) {
            // Let the original decide whether it handles the key (window
            // picker shown, a workspace key), but catch the switch it makes.
            const saved = Main.wm.actionMoveWorkspace;
            let handled = false;
            Main.wm.actionMoveWorkspace = () => {
                handled = true;
            };
            let res;
            try {
                res = orig.call(this, actor, event);
            } finally {
                Main.wm.actionMoveWorkspace = saved;
            }
            if (!handled)
                return res;
            const key = event.get_key_symbol();
            const monitor = global.display.get_current_monitor();
            const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;
            if (key === Clutter.KEY_Home)
                self._switchToDesktop(monitor, 0, 'Home');
            else if (key === Clutter.KEY_End)
                self._switchToDesktop(monitor, global.workspace_manager.n_workspaces - 1, 'End');
            else
                self._step(monitor, (key === Clutter.KEY_Page_Up) !== rtl ? -1 : 1, 'Page Up/Down');
            return Clutter.EVENT_STOP;
        });
        this._patch(Display, '_switchWorkspaceBegin', () => function (tracker, monitor) {
            const m = Main.layoutManager.monitors[monitor] ? monitor : Main.layoutManager.primaryIndex;
            const adj = self.adjFor(m);
            if (!adj)
                return;
            this._pmdSwipe = {monitor: m, adj};
            if (this._gestureActive)
                adj.remove_transition('value');
            const distance = global.workspace_manager.layout_rows === -1 ? this.height : this.width;
            for (const view of this._workspacesViews)
                view.startTouchGesture();
            const progress = adj.value / adj.page_size;
            const points = Array.from({length: global.workspace_manager.n_workspaces}, (v, i) => i);
            tracker.confirmSwipe(distance, points, progress, Math.round(progress));
            this._gestureActive = true;
        });
        this._patch(Display, '_switchWorkspaceUpdate', () => function (tracker, progress) {
            const adj = this._pmdSwipe?.adj;
            if (adj)
                adj.value = progress * adj.page_size;
        });
        this._patch(Display, '_switchWorkspaceEnd', () => function (tracker, duration, endProgress) {
            const swipe = this._pmdSwipe;
            this._pmdSwipe = null;
            if (!swipe) {
                this._endTouchGesture();
                return;
            }
            swipe.adj.ease(endProgress, {
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                duration,
                onComplete: () => {
                    self._switchToDesktop(swipe.monitor, endProgress, 'swipe');
                    this._endTouchGesture();
                },
            });
        });

        // The always-present thumbnails box on the primary monitor was made
        // before we were enabled: point it at our adjustment.
        this._primaryBox = Main.overview._overview?._controls?._thumbnailsBox ?? null;
        if (this._primaryBox) {
            this._primaryBoxAdj = this._primaryBox._scrollAdjustment;
            this._addBox(this._primaryBox);
        }

        // The dots in the Activities button show the primary monitor.
        this._dots = [...Main.panel.statusArea.activities ?? []]
            .find(c => c._workspacesAdjustment && c._updateExpansion) ?? null;
        if (this._dots) {
            this._dots._updateExpansion = function () {
                const adj = self.adjFor(Main.layoutManager.primaryIndex) ?? this._workspacesAdjustment;
                const indicators = this._getActiveIndicators();
                const n = indicators.length;
                const widthMultiplier = n <= 2 ? 3.625 : n <= 5 ? 3.25 : 2.75;
                this.get_children().forEach((indicator, index) => {
                    indicator.expansion = Math.clamp(1 - Math.abs(index - adj.value), 0, 1);
                    indicator.widthMultiplier = widthMultiplier;
                });
            };
        }

        this.sync();
    }

    disable() {
        for (const [obj, name, orig, own] of this._patches.reverse()) {
            if (own)
                obj[name] = orig;
            else
                delete obj[name];
        }
        this._patches = [];
        if (this._primaryBox && this._primaryBoxAdj)
            this._bindBox(this._primaryBox, this._primaryBoxAdj);
        this._primaryBox = null;
        this._primaryBoxAdj = null;
        for (const box of this._boxes)
            box.disconnectObject(this);
        this._boxes.clear();
        this._views.clear();
        if (this._dots) {
            delete this._dots._updateExpansion;
            this._dots._updateExpansion();
            this._dots = null;
        }
        for (const adj of this._adjs)
            adj?.disconnectObject(this);
        this._adjs = [];
    }

    // Replace obj[name]; make(orig) returns the replacement.
    _patch(obj, name, make) {
        const own = Object.prototype.hasOwnProperty.call(obj, name);
        const orig = obj[name];
        this._patches.push([obj, name, orig, own]);
        obj[name] = make(orig);
    }

    // --- per-monitor adjustments ---------------------------------------------

    adjFor(monitor) {
        if (!this._ext._labels?.[monitor])
            return null;
        let adj = this._adjs[monitor];
        if (!adj) {
            const n = global.workspace_manager.n_workspaces;
            adj = new St.Adjustment({
                actor: Main.layoutManager.overviewGroup,
                value: this._desktop(monitor),
                lower: 0,
                upper: n,
                page_increment: 1,
                page_size: 1,
                step_increment: 0,
            });
            adj.connectObject('notify::value', () => {
                if (monitor === Main.layoutManager.primaryIndex)
                    this._dots?._updateExpansion();
            }, this);
            this._adjs[monitor] = adj;
        }
        return adj;
    }

    _desktop(monitor) {
        const active = global.workspace_manager.get_active_workspace_index();
        return this._ext._labels?.[monitor]?.[active] ?? active;
    }

    _key(monitor, realIndex) {
        return this._ext._labels?.[monitor]?.[realIndex] ?? realIndex;
    }

    _monitorAt(event) {
        const [x, y] = event.get_coords();
        const m = global.display.get_monitor_index_for_rect(new Mtk.Rectangle({x, y, width: 1, height: 1}));
        return m >= 0 ? m : global.display.get_current_monitor();
    }

    // --- switching -----------------------------------------------------------

    _switchTo(monitor, realIndex, why) {
        this._switchToDesktop(monitor, this._key(monitor, realIndex), why);
    }

    _switchToDesktop(monitor, desktop, why) {
        const ext = this._ext;
        if (!ext._labels?.[monitor] || !(desktop >= 0 && desktop < ext._labels[monitor].length))
            return;
        ext._runFixupNow();
        ext._log(`OVERVIEW ${why}: mon${monitor} -> desktop ${desktop + 1}`);
        if (desktop !== ext._currentDesktop(monitor))
            ext._switchMonitor(monitor, desktop, null);
        else
            this.sync();
    }

    _step(monitor, delta, why) {
        if (!this._ext._labels?.[monitor])
            return;
        this._switchToDesktop(monitor, this._ext._currentDesktop(monitor) + delta, why);
    }

    // --- keeping the views in step with the label table ----------------------

    _addBox(box) {
        if (this._boxes.has(box))
            return;
        this._boxes.add(box);
        box.connectObject('destroy', () => this._boxes.delete(box), this);
        const adj = this.adjFor(box._monitorIndex);
        if (adj && box._scrollAdjustment !== adj)
            this._bindBox(box, adj);
        this._sortBox(box);
    }

    _bindBox(box, adj) {
        box._scrollAdjustment?.disconnectObject(box);
        box._scrollAdjustment = adj;
        adj.connectObject('notify::value', () => box._updateIndicator(), box);
        box.queue_relayout();
    }

    _sortView(view) {
        const m = view._monitorIndex;
        if (!view._workspaces?.length)
            return;
        view._workspaces.sort((a, b) =>
            this._key(m, a.metaWorkspace.index()) - this._key(m, b.metaWorkspace.index()));
        view._updateWorkspacesState();
        view._updateVisibility();
        view._raiseActiveWorkspace();
        view.queue_relayout();
    }

    _sortBox(box) {
        const m = box._monitorIndex;
        if (!box._thumbnails?.length)
            return;
        box._thumbnails.sort((a, b) =>
            this._key(m, a.metaWorkspace.index()) - this._key(m, b.metaWorkspace.index()));
        box.queue_relayout();
    }

    // Called by the extension whenever the labels or the active workspace
    // change: re-sort every view and move each monitor's adjustment to its
    // current desktop.
    sync() {
        const ext = this._ext;
        if (!ext._labels || ext._pendingFixup)
            return;
        const n = global.workspace_manager.n_workspaces;
        const animate = Main.overview.visible;
        for (let m = 0; m < ext._labels.length; m++) {
            const adj = this.adjFor(m);
            if (!adj)
                continue;
            if (adj.upper !== n)
                adj.upper = n;
            const target = this._desktop(m);
            const moving = adj.get_transition('value');
            if (adj.value === target && !moving)
                continue;
            if (this._swipeActive(m))
                continue;
            adj.remove_transition('value');
            if (animate) {
                adj.ease(target, {duration: SWITCH_TIME, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
            } else {
                adj.value = target;
            }
        }
        for (const box of this._boxes) {
            const adj = this.adjFor(box._monitorIndex);
            if (adj && box._scrollAdjustment !== adj)
                this._bindBox(box, adj);
            this._sortBox(box);
            box._updateIndicator();
        }
        for (const view of this._views)
            this._sortView(view);
        this._dots?._updateExpansion();
    }

    _swipeActive(monitor) {
        const display = Main.overview._overview?._controls?._workspacesDisplay;
        return display?._pmdSwipe?.monitor === monitor;
    }
}
