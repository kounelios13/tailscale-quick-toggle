'use strict';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { TailscaleClient } from './tailscaleClient.js';
import { TailscaleIndicator } from './quickSettings.js';

export default class TailscaleQuickToggleExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._client = new TailscaleClient();
        this._indicator = new TailscaleIndicator(
            this._settings,
            this._client,
            () => this.openPreferences()
        );

        if (this._settings.get_boolean('auto-connect')) {
            this._autoConnect().catch(error => {
                const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
                const details = stderr ? `${error.message} (stderr: ${stderr})` : error.message;
                console.error(`[Tailscale Quick Toggle] auto-connect failed: ${details}`);
            });
        }
    }

    disable() {
        this._client?.cancel();
        this._indicator?.destroy();
        this._indicator = null;
        this._client = null;
        this._settings = null;
    }

    async _autoConnect() {
        try {
            await this._client.ensureUp();
            if (this._indicator)
                await this._indicator.refreshStatus();
        } catch (error) {
            if (this._indicator)
                await this._indicator.refreshStatus();
        }
    }
}
