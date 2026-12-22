import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Adw from 'gi://Adw';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    TailscaleClient,
    findExitNodePeer,
    formatPeerLabel,
    isCancelledError,
    normalizeExitNode,
    suggestExitNode,
    validateExitNode,
} from './tailscaleClient.js';

export default class TailscaleQuickTogglePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const client = new TailscaleClient();
        let closed = false;
        let status = null;
        let statusError = null;
        let suggestedNode = null;
        let syncingEntry = false;

        window.set_title(_('Tailscale Quick Toggle'));
        window.set_default_size(560, 520);
        window.set_search_enabled(true);

        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'network-vpn-symbolic',
        });
        window.add(page);

        const exitGroup = new Adw.PreferencesGroup({
            title: _('Exit Node'),
            description: _('Choose the dedicated Tailscale exit node used by the Quick Settings toggle.'),
        });
        page.add(exitGroup);

        const entryRow = new Adw.EntryRow({
            title: _('Exit node IP or hostname'),
            text: settings.get_string('exit-node'),
            show_apply_button: true,
        });
        exitGroup.add(entryRow);

        const validationRow = new Adw.ActionRow({
            title: _('Exit node check'),
            subtitle: _('Checking available exit nodes…'),
            use_markup: false,
        });

        const useDetectedButton = new Gtk.Button({
            label: _('Use detected'),
            valign: Gtk.Align.CENTER,
            visible: false,
        });
        validationRow.add_suffix(useDetectedButton);
        exitGroup.add(validationRow);

        const updateSuggestedButton = currentValue => {
            const show = !!suggestedNode && currentValue !== suggestedNode;
            useDetectedButton.visible = show;
            if (show)
                useDetectedButton.tooltip_text = `${_('Set exit node to')} ${suggestedNode}`;
        };

        const updateValidation = () => {
            const {value, valid, error} = validateExitNode(entryRow.text ?? '');
            updateSuggestedButton(value);

            if (!value) {
                entryRow.remove_css_class('error');
                validationRow.subtitle = suggestedNode
                    ? `${_('No exit node configured. Detected exit node')}: ${suggestedNode}`
                    : _('No exit node configured. The dedicated exit node action will stay disabled until one is set.');
                return;
            }

            if (!valid) {
                entryRow.add_css_class('error');
                validationRow.subtitle = error;
                return;
            }

            entryRow.remove_css_class('error');

            if (statusError) {
                validationRow.subtitle =
                    `${_('Warning: could not query Tailscale')} (${statusError}). ${_('The entry will be used as-is.')}`;
                return;
            }

            if (!status) {
                validationRow.subtitle = _('Checking available exit nodes…');
                return;
            }

            const match = findExitNodePeer(value, status);
            if (match) {
                validationRow.subtitle = `${_('Exit node available')}: ${formatPeerLabel(match)}`;
                return;
            }

            const knownPeers = status.exitNodePeers ?? [];
            if (knownPeers.length === 0) {
                validationRow.subtitle = _(
                    'Warning: no exit node peers were reported by Tailscale. The entry will be used as-is.'
                );
                return;
            }

            validationRow.subtitle =
                `${_('Warning')}: "${value}" ${_('is not advertised as an exit node by any peer. You can still use it.')}`;
        };

        const setEntryTextClean = text => {
            syncingEntry = true;
            entryRow.text = text;
            entryRow.show_apply_button = false;
            entryRow.show_apply_button = true;
            syncingEntry = false;
        };

        const persistExitNode = raw => {
            const {value, valid} = validateExitNode(raw);
            if (!value) {
                if (entryRow.text !== '')
                    setEntryTextClean('');
                settings.set_string('exit-node', '');
                updateValidation();
                return;
            }

            if (!valid) {
                updateValidation();
                return;
            }

            if (entryRow.text !== value)
                setEntryTextClean(value);
            settings.set_string('exit-node', value);
            updateValidation();
        };

        entryRow.connect('apply', () => persistExitNode(entryRow.text ?? ''));
        entryRow.connect('notify::text', () => {
            if (!syncingEntry)
                updateValidation();
        });

        useDetectedButton.connect('clicked', () => {
            if (suggestedNode)
                persistExitNode(suggestedNode);
        });

        const exitNodeSettingId = settings.connect('changed::exit-node', () => {
            const stored = settings.get_string('exit-node');
            if (normalizeExitNode(entryRow.text ?? '') !== stored) {
                setEntryTextClean(stored);
                updateValidation();
            }
        });

        updateValidation();

        const behaviorGroup = new Adw.PreferencesGroup({
            title: _('Connection'),
        });
        page.add(behaviorGroup);

        const lanRow = new Adw.SwitchRow({
            title: _('Allow LAN access'),
            subtitle: _('Keep direct access to the local network while using an exit node.'),
        });
        settings.bind('allow-lan-access', lanRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(lanRow);

        const autoRow = new Adw.SwitchRow({
            title: _('Auto-connect on login'),
            subtitle: _(
                'Run "tailscale up" when the extension starts if Tailscale is disconnected. ' +
                'Tailscale\'s own saved preferences, including any exit node, are preserved.'
            ),
        });
        settings.bind('auto-connect', autoRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(autoRow);

        const displayGroup = new Adw.PreferencesGroup({
            title: _('Display'),
        });
        page.add(displayGroup);

        const showRow = new Adw.SwitchRow({
            title: _('Show in Quick Settings'),
            subtitle: _('Show the Tailscale pill and panel indicator.'),
        });
        settings.bind('show-in-quick-settings', showRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(showRow);

        const refreshRow = new Adw.SpinRow({
            title: _('Status refresh interval'),
            subtitle: _('Seconds between background status checks.'),
            adjustment: new Gtk.Adjustment({
                lower: 5,
                upper: 300,
                step_increment: 5,
                page_increment: 30,
                value: settings.get_int('refresh-interval'),
            }),
        });
        settings.bind('refresh-interval', refreshRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(refreshRow);

        window.connect('close-request', () => {
            closed = true;
            settings.disconnect(exitNodeSettingId);
            client.cancel();
            return false;
        });

        client.getStatus().then(result => {
            if (closed)
                return;

            status = result;
            statusError = null;
            suggestedNode = suggestExitNode(result);
            updateValidation();
        }).catch(error => {
            if (closed || isCancelledError(error))
                return;

            status = null;
            statusError = error instanceof Error ? error.message : String(error);
            suggestedNode = null;
            updateValidation();
        });
    }
}
