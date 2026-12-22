import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    isCancelledError,
    logExtensionError,
    validateExitNode,
} from './tailscaleClient.js';

const ICON_ACTIVE = 'network-vpn-symbolic';
const ICON_OFF = 'network-vpn-disconnected-symbolic';
const ICON_BUSY = 'network-vpn-acquiring-symbolic';

const ORNAMENT_ON = PopupMenu.Ornament.DOT;
const ORNAMENT_OFF = PopupMenu.Ornament.NO_DOT;

const Action = Object.freeze({
    DIRECT: 'direct',
    EXIT_NODE: 'exit-node',
    OFF: 'off',
});

export const TailscaleToggle = GObject.registerClass({
    GTypeName: 'TailscaleQuickToggleToggle',
}, class TailscaleToggle extends QuickSettings.QuickMenuToggle {
    _init(settings, client, openPreferences) {
        super._init({
            title: 'Tailscale',
            toggleMode: false,
        });

        this._settings = settings;
        this._client = client;
        this._openPreferences = openPreferences;
        this._destroyed = false;
        this._busy = false;
        this._refreshing = false;
        this._requestSeq = 0;
        this._lastStatus = null;
        this._iconName = ICON_OFF;

        this._setIcon(ICON_OFF);
        this.menu.setHeader(ICON_OFF, 'Tailscale', _('Checking status…'));

        // Clicking the pill itself expands the inline menu, like the
        // expandable Bluetooth/GSConnect Quick Settings pills.
        this.connect('clicked', () => {
            if (!this.menu.isOpen)
                this.menu.open();
        });

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen && !this._destroyed && !this._busy)
                this.refresh();
        });

        this._errorItem = new PopupMenu.PopupMenuItem('');
        this._errorItem.setSensitive(false);
        this._errorItem.visible = false;
        this._errorItem.label.clutter_text.line_wrap = true;
        this._errorItem.label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._errorItem.label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this.menu.addMenuItem(this._errorItem);

        this._directItem = new PopupMenu.PopupMenuItem(_('Turn on (direct)'));
        this._directItem.connect('activate', () => this._activate(Action.DIRECT));
        this.menu.addMenuItem(this._directItem);

        this._exitNodeItem = new PopupMenu.PopupMenuItem(_('Use Dedicated Exit Node'));
        this._exitNodeItem.connect('activate', () => this._activate(Action.EXIT_NODE));
        this.menu.addMenuItem(this._exitNodeItem);

        this._offItem = new PopupMenu.PopupMenuItem(_('Turn off (disconnect)'));
        this._offItem.connect('activate', () => this._activate(Action.OFF));
        this.menu.addMenuItem(this._offItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._settingsItem = this.menu.addAction(_('Tailscale Settings…'), () => {
            this.menu.close();
            this._openPreferences();
        });

        this._exitNodeSettingId = settings.connect(
            'changed::exit-node',
            () => this._updateActionSensitivity()
        );

        this._updateActionSensitivity();
    }

    _setIcon(iconName) {
        this._iconName = iconName;
        this.iconName = iconName;
    }

    _setStatusText(text) {
        this.subtitle = text;
        this.menu.setHeader(this._iconName, 'Tailscale', text);
    }

    _updateActionSensitivity() {
        if (this._destroyed)
            return;

        const sensitive = !this._busy;
        const {valid: hasValidExitNode} = validateExitNode(
            this._settings?.get_string('exit-node') ?? ''
        );

        this._directItem.setSensitive(sensitive);
        this._exitNodeItem.setSensitive(sensitive && hasValidExitNode);
        this._offItem.setSensitive(sensitive);
        // Keep Settings accessible even while a CLI action is in flight.
        this._settingsItem.setSensitive(true);
    }

    _setBusy(busy) {
        this._busy = busy;
        this._updateActionSensitivity();
        if (busy) {
            this._errorItem.visible = false;
            this._setIcon(ICON_BUSY);
            this._setStatusText(_('Working…'));
        }
    }

    _updateOrnaments(status) {
        if (!status) {
            this._directItem.setOrnament(ORNAMENT_OFF);
            this._exitNodeItem.setOrnament(ORNAMENT_OFF);
            this._offItem.setOrnament(ORNAMENT_OFF);
            return;
        }

        const directActive = status.running && !status.activeExitNodeId;
        const exitActive = status.running && !!status.activeExitNodeId;
        const offActive = status.backendState === 'Stopped';

        this._directItem.setOrnament(directActive ? ORNAMENT_ON : ORNAMENT_OFF);
        this._exitNodeItem.setOrnament(exitActive ? ORNAMENT_ON : ORNAMENT_OFF);
        this._offItem.setOrnament(offActive ? ORNAMENT_ON : ORNAMENT_OFF);
    }

    _statusText(status) {
        if (status.running) {
            if (status.activeExitNodeId) {
                const node = status.activeExitNode;
                const name = node?.hostname ||
                    node?.dnsName ||
                    status.activeExitNodeIps[0] ||
                    status.activeExitNodeId;
                return `${_('Exit node')}: ${name}`;
            }
            return _('Direct (no exit node)');
        }

        if (status.backendState === 'Stopped')
            return _('Off (disconnected)');
        if (status.backendState === 'Starting')
            return _('Starting…');

        const state = status.backendState || _('unknown');
        return `${_('Off')} (${state})`;
    }

    _applyStatus(status) {
        this._lastStatus = status;
        this._errorItem.visible = false;
        this.checked = status.running;
        this._setIcon(status.running ? ICON_ACTIVE : ICON_OFF);
        this._setStatusText(this._statusText(status));
        this._updateOrnaments(status);
    }

    showError(error, context = '') {
        if (this._destroyed || isCancelledError(error))
            return;

        logExtensionError(context, error);

        const message = error instanceof Error ? error.message : String(error);
        const lastRunning = !!this._lastStatus?.running;

        this._errorItem.label.text = message;
        this._errorItem.visible = true;
        this.checked = lastRunning;
        this._setIcon(lastRunning ? ICON_ACTIVE : ICON_OFF);
        this._setStatusText(_('Error (open menu)'));
        this._updateOrnaments(this._lastStatus);
    }

    async refresh() {
        if (this._destroyed || this._refreshing || this._busy)
            return;

        const seq = ++this._requestSeq;
        this._refreshing = true;
        try {
            const status = await this._client.getStatus();
            if (this._destroyed || this._busy || seq !== this._requestSeq)
                return;
            this._applyStatus(status);
        } catch (error) {
            if (this._destroyed || isCancelledError(error) || this._busy || seq !== this._requestSeq)
                return;
            this.showError(error, 'status refresh failed');
        } finally {
            this._refreshing = false;
        }
    }

    async _activate(action) {
        if (this._destroyed || this._busy)
            return;

        const seq = ++this._requestSeq;
        this._setBusy(true);
        try {
            let status;
            switch (action) {
            case Action.DIRECT:
                status = await this._client.turnOn();
                break;
            case Action.EXIT_NODE:
                status = await this._client.useExitNode(
                    this._settings.get_string('exit-node'),
                    this._settings.get_boolean('allow-lan-access')
                );
                break;
            case Action.OFF:
                status = await this._client.turnOff();
                break;
            default:
                throw new Error(`Unknown Tailscale action: ${action}`);
            }

            if (this._destroyed || seq !== this._requestSeq)
                return;
            this._setBusy(false);
            this._applyStatus(status);
        } catch (error) {
            if (this._destroyed || isCancelledError(error) || seq !== this._requestSeq)
                return;
            this._setBusy(false);
            this.showError(error, `action "${action}" failed`);
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._exitNodeSettingId) {
            this._settings?.disconnect(this._exitNodeSettingId);
            this._exitNodeSettingId = 0;
        }
        this._settings = null;
        this._client = null;
        this._openPreferences = null;
        super.destroy();
    }
});

export const TailscaleIndicator = GObject.registerClass({
    GTypeName: 'TailscaleQuickToggleIndicator',
}, class TailscaleIndicator extends QuickSettings.SystemIndicator {
    _init(settings, client, openPreferences, {deferInitialRefresh = false} = {}) {
        super._init();

        this._settings = settings;
        this._destroyed = false;
        this._timeoutId = 0;

        this._indicator = this._addIndicator();
        this._toggle = new TailscaleToggle(settings, client, openPreferences);
        this._iconBinding = this._toggle.bind_property(
            'icon-name',
            this._indicator,
            'icon-name',
            GObject.BindingFlags.SYNC_CREATE
        );
        this.quickSettingsItems.push(this._toggle);

        this._settingsIds = [
            settings.connect('changed::show-in-quick-settings', () => this._syncVisibility(true)),
            settings.connect('changed::refresh-interval', () => this._restartTimer()),
        ];

        const quickSettingsMenu = Main.panel.statusArea.quickSettings;
        quickSettingsMenu.addExternalIndicator(this);

        this._syncVisibility(!deferInitialRefresh);
    }

    _stopTimer() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
    }

    _syncVisibility(triggerRefresh = false) {
        if (this._destroyed)
            return;

        const visible = this._settings.get_boolean('show-in-quick-settings');
        for (const item of this.quickSettingsItems)
            item.visible = visible;
        this._indicator.visible = visible;

        if (visible) {
            this._restartTimer();
            if (triggerRefresh)
                this.refreshStatus();
        } else {
            this._stopTimer();
        }
    }

    _restartTimer() {
        this._stopTimer();
        if (this._destroyed || !this._settings.get_boolean('show-in-quick-settings'))
            return;

        const seconds = Math.max(5, this._settings.get_int('refresh-interval'));
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._toggle.refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async refreshStatus() {
        if (this._destroyed)
            return;
        await this._toggle.refresh();
    }

    showError(error, context = '') {
        if (this._destroyed)
            return;
        this._toggle.showError(error, context);
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        this._stopTimer();

        this._iconBinding?.unbind();
        this._iconBinding = null;

        for (const id of this._settingsIds ?? [])
            this._settings.disconnect(id);
        this._settingsIds = [];

        for (const item of this.quickSettingsItems)
            item.destroy();
        this.quickSettingsItems = [];

        this._indicator = null;
        this._toggle = null;
        this._settings = null;

        super.destroy();
    }
});
