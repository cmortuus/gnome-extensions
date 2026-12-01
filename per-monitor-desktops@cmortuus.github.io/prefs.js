// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 cmortuus

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class PerMonitorDesktopsPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: 'Per-Monitor Desktops',
            description: 'Workspace hotkeys switch only the monitor under the mouse cursor.',
        });
        page.add(group);

        const count = new Adw.SpinRow({
            title: 'Desktops per monitor',
            adjustment: new Gtk.Adjustment({lower: 2, upper: 12, step_increment: 1}),
        });
        settings.bind('num-desktops', count, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(count);

        for (const [key, title, subtitle] of [
            ['show-osd', 'Show popup on switch', 'A "Desktop N" popup on the monitor that changed'],
            ['show-indicator', 'Show top bar indicator', 'Current desktop of each monitor, left to right'],
            ['animate', 'Slide animation', 'Slide only the monitor that changed'],
            ['dock-cycle', 'Dock click cycles windows in order',
                'Each click on a focused app goes to its next window, across monitors and desktops. ' +
                'Needs the dock\'s click action set to "Cycle through windows".'],
            ['debug', 'Debug logging', "Log to the journal: journalctl --user -f -o cat | grep -F '[pmd]'"],
        ]) {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        }

        const sessionGroup = new Adw.PreferencesGroup({
            title: 'Reopen Windows at Login',
            description: 'Relaunches the apps that were open and puts each window back on its monitor, desktop, position and size.',
        });
        page.add(sessionGroup);

        const restore = new Adw.SwitchRow({title: 'Reopen windows at login'});
        settings.bind('restore-session', restore, 'active', Gio.SettingsBindFlags.DEFAULT);
        sessionGroup.add(restore);

        const exclude = new Adw.EntryRow({
            title: 'Never reopen (app ids, comma separated, e.g. org.gnome.Nautilus)',
            text: settings.get_strv('restore-exclude').join(', '),
            show_apply_button: true,
        });
        exclude.connect('apply', () => {
            settings.set_strv('restore-exclude',
                exclude.text.split(',').map(t => t.trim()).filter(t => t));
        });
        settings.bind('restore-session', exclude, 'sensitive', Gio.SettingsBindFlags.GET);
        sessionGroup.add(exclude);

        window.add(page);
    }
}
