'use strict';

import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Adw from 'gi://Adw';

import { ExtensionPreferences, gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { TailscaleClient, nodeMatchesPeer, nodeIsKnownExitNode } from './tailscaleClient.js';

function peerLabel(peer) {
    const address = peer.ips?.[0] ?? peer.dnsName ?? peer.hostname;
    return peer.hostname ? `${peer.hostname} (${address})` : address;
}

export default class TailscaleQuickTogglePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const client = new TailscaleClient();
        let closed = false;
        let status = null;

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
        });
        exitGroup.add(entryRow);

        const validationRow = new Adw.ActionRow({
            title: _('Exit node check'),
            subtitle: _('Checking available exit nodes…'),
            use_markup: false,
        });
        exitGroup.add(validationRow);

        const updateValidation = () => {
            const value = (entryRow.text ?? '').trim();

            if (!value) {
                validationRow.subtitle = _(
                    'No exit node configured. The dedicated exit node action will stay disabled until one is set.'
                );
                return;
            }

            if (!status) {
                validationRow.subtitle = _(
                    'Warning: Tailscale status is unavailable. The entry will be used as-is.'
                );
                return;
            }

            const knownPeers = status.exitNodePeers ?? [];
            const active = status.activeExitNode ?? null;
            const known = nodeIsKnownExitNode(value, status);

            if (knownPeers.length === 0 && !known) {
                validationRow.subtitle = _(
                    'Warning: no exit node peers were reported by Tailscale. The entry will be used as-is.'
                );
                return;
            }

            const match = knownPeers.find(peer => nodeMatchesPeer(value, peer)) ??
                (active && nodeMatchesPeer(value, active) ? active : null);

            if (known) {
                validationRow.subtitle = _('Exit node available: %s').format(
                    match ? peerLabel(match) : value
                );
                return;
            }

            validationRow.subtitle = _(
                'Warning: "%s" is not advertised as an exit node by any peer. You can still use it.'
            ).format(value);
        };

        settings.bind('exit-node', entryRow, 'text', Gio.SettingsBindFlags.DEFAULT);
        entryRow.connect('notify::text', updateValidation);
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
            client.cancel();
            return false;
        });

        client.getStatus().then(result => {
            if (closed)
                return;

            status = result;
            const currentValue = (entryRow.text ?? '').trim();
            if (!currentValue) {
                const active = result.activeExitNode;
                const activeAddress = result.activeExitNodeIps?.[0] ??
                    active?.ips?.[0] ??
                    active?.dnsName ??
                    active?.hostname;
                const firstPeer = result.exitNodePeers?.[0];
                const detected = activeAddress ??
                    firstPeer?.ips?.[0] ??
                    firstPeer?.dnsName ??
                    firstPeer?.hostname;

                if (detected)
                    entryRow.text = detected;
            }

            updateValidation();
        }).catch(error => {
            if (closed)
                return;

            status = null;
            validationRow.subtitle = _(
                'Warning: could not query Tailscale (%s). The entry will be used as-is.'
            ).format(error.message);
        });
    }
}
