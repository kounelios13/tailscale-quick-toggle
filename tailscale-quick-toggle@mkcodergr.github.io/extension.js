import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {TailscaleClient, isCancelledError} from './tailscaleClient.js';
import {TailscaleIndicator} from './quickSettings.js';

export default class TailscaleQuickToggleExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._client = new TailscaleClient();
        const autoConnect = this._settings.get_boolean('auto-connect');

        this._indicator = new TailscaleIndicator(
            this._settings,
            this._client,
            () => this.openPreferences(),
            {deferInitialRefresh: autoConnect}
        );

        if (autoConnect)
            this._autoConnect();
    }

    disable() {
        this._client?.cancel();
        this._indicator?.destroy();
        this._indicator = null;
        this._client = null;
        this._settings = null;
    }

    async _autoConnect() {
        const client = this._client;
        try {
            await client.ensureUp();
            if (this._indicator)
                await this._indicator.refreshStatus();
        } catch (error) {
            if (!this._indicator || isCancelledError(error))
                return;
            this._indicator.showError(error, 'auto-connect failed');
        }
    }
}
