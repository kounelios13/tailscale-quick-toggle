'use strict';

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/**
 * Error thrown for Tailscale CLI failures with a user-facing message.
 */
export class TailscaleError extends Error {
    constructor(message, {stderr = '', exitCode = null} = {}) {
        super(message);
        this.name = 'TailscaleError';
        this.stderr = stderr;
        this.exitCode = exitCode;
        this.cancelled = false;
    }
}

function cleanNodeValue(value) {
    return (value ?? '').trim().toLowerCase().replace(/\.$/, '');
}

/**
 * Check whether a configured exit-node value refers to a Tailscale peer.
 * Accepts an IP, full DNS name, hostname, peer ID, or the first DNS label.
 */
export function nodeMatchesPeer(node, peer) {
    const needle = cleanNodeValue(node);
    if (!needle || !peer)
        return false;

    const candidates = [
        peer.id,
        peer.hostname,
        peer.dnsName,
        ...(peer.ips ?? []),
    ]
        .filter(Boolean)
        .map(candidate => cleanNodeValue(candidate));

    if (candidates.includes(needle))
        return true;

    const firstLabel = cleanNodeValue((peer.dnsName ?? '').split('.')[0]);
    return !!firstLabel && firstLabel === needle;
}

/**
 * True when the configured value matches a peer that advertises itself as an
 * exit node (or matches the currently active exit node).
 */
export function nodeIsKnownExitNode(node, status) {
    if (!node || !status)
        return false;

    if ((status.exitNodePeers ?? []).some(peer => nodeMatchesPeer(node, peer)))
        return true;

    const active = status.activeExitNode;
    if (!active)
        return false;

    return nodeMatchesPeer(node, active) ||
        (status.activeExitNodeIps ?? []).some(ip => cleanNodeValue(ip) === cleanNodeValue(node));
}

/**
 * Async wrapper around the Tailscale CLI. Never blocks the GNOME Shell UI.
 */
const EXIT_NODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const TRUSTED_TAILSCALE_PATHS = ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];

function findTailscaleBinary() {
    for (const path of TRUSTED_TAILSCALE_PATHS) {
        if (GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE))
            return path;
    }
    return GLib.find_program_in_path('tailscale') || 'tailscale';
}

function isValidExitNode(value) {
    return typeof value === 'string' && EXIT_NODE_PATTERN.test(value);
}

export class TailscaleClient {
    constructor() {
        this._binary = findTailscaleBinary();
        this._cancellable = new Gio.Cancellable();
    }

    cancel() {
        this._cancellable.cancel();
    }

    _isCancelled(error) {
        if (error?.cancelled === true)
            return true;
        return error instanceof GLib.Error &&
            error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
    }

    _cancelledError() {
        const error = new TailscaleError('Operation cancelled');
        error.cancelled = true;
        return error;
    }

    _run(args) {
        const argv = [this._binary, ...args];

        return new Promise((resolve, reject) => {
            if (this._cancellable.is_cancelled()) {
                reject(this._cancelledError());
                return;
            }

            let proc;
            try {
                proc = Gio.Subprocess.new(
                    argv,
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
                );
            } catch (error) {
                reject(new TailscaleError(`Unable to run tailscale: ${error.message}`));
                return;
            }

            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                let ok, stdout, stderr;
                try {
                    [ok, stdout, stderr] = p.communicate_utf8_finish(res);
                } catch (error) {
                    if (this._isCancelled(error))
                        reject(error);
                    else
                        reject(new TailscaleError(`tailscale ${args[0]} failed: ${error.message}`));
                    return;
                }

                const exited = p.get_if_exited();
                const exitCode = exited ? p.get_exit_status() : null;
                if (ok && exited && exitCode === 0) {
                    resolve({stdout: stdout ?? '', stderr: stderr ?? ''});
                    return;
                }

                const raw = (stderr || stdout || '').trim();
                reject(new TailscaleError(
                    this._friendlyError(raw, args),
                    {stderr: raw, exitCode}
                ));
            });
        });
    }

    _friendlyError(raw, args) {
        const lower = raw.toLowerCase();

        if (lower.includes('operator') ||
            lower.includes('permission denied') ||
            lower.includes('access denied') ||
            lower.includes('must be root') ||
            lower.includes('not root')) {
            return 'Permission denied by tailscaled. Run "sudo tailscale set --operator=$USER" once, then retry.';
        }

        if (lower.includes('failed to connect to local tailscaled') ||
            lower.includes('dial unix') ||
            lower.includes('connection refused') ||
            lower.includes('no such file or directory')) {
            return 'Cannot reach tailscaled. Is the Tailscale service running?';
        }

        const firstLine = raw.split('\n')[0].trim();
        return `tailscale ${args[0]} failed${firstLine ? `: ${firstLine}` : ''}`;
    }

    _peerFromJson(peer) {
        return {
            id: peer.ID ?? '',
            hostname: peer.HostName || peer.ID || '',
            dnsName: (peer.DNSName ?? '').replace(/\.$/, ''),
            ips: peer.TailscaleIPs ?? [],
            online: !!peer.Online,
            exitNodeOption: !!peer.ExitNodeOption,
            exitNode: !!peer.ExitNode,
        };
    }

    async getStatus() {
        const {stdout} = await this._run(['status', '--json']);

        let data;
        try {
            data = JSON.parse(stdout);
        } catch (error) {
            throw new TailscaleError(`Could not parse tailscale status output: ${error.message}`);
        }

        const peers = Object.values(data.Peer ?? {}).map(peer => this._peerFromJson(peer));
        const exitNodeStatus = data.ExitNodeStatus ?? null;
        const activeExitNodeId = exitNodeStatus?.ID ?? '';
        const activeExitNodeIps = exitNodeStatus?.TailscaleIPs ?? [];
        const activeExitNode = activeExitNodeId || activeExitNodeIps.length
            ? peers.find(peer =>
                (activeExitNodeId && peer.id === activeExitNodeId) ||
                peer.ips.some(ip => activeExitNodeIps.includes(ip))
            ) ?? null
            : null;

        const backendState = data.BackendState || 'Unknown';
        const running = backendState === 'Running';

        return {
            backendState,
            running,
            mode: running ? (activeExitNodeId ? 'exit-node' : 'direct') : 'off',
            activeExitNodeId,
            activeExitNode,
            activeExitNodeIps,
            exitNodePeers: peers.filter(peer => peer.exitNodeOption),
            peers,
            self: data.Self ?? null,
        };
    }

    _delay(ms) {
        return new Promise((resolve, reject) => {
            if (this._cancellable.is_cancelled()) {
                reject(this._cancelledError());
                return;
            }

            let timeoutId = 0;
            let cancelledId = 0;

            const cleanup = () => {
                if (timeoutId) {
                    GLib.source_remove(timeoutId);
                    timeoutId = 0;
                }
                if (cancelledId) {
                    this._cancellable.disconnect(cancelledId);
                    cancelledId = 0;
                }
            };

            cancelledId = this._cancellable.connect(() => {
                // Disconnecting the cancellable's signal from inside its own
                // callback deadlocks, so just remove the pending timeout here.
                if (timeoutId) {
                    GLib.source_remove(timeoutId);
                    timeoutId = 0;
                }
                cancelledId = 0;
                reject(this._cancelledError());
            });

            if (this._cancellable.is_cancelled()) {
                cleanup();
                reject(this._cancelledError());
                return;
            }

            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                timeoutId = 0;
                cleanup();
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    async _waitForStatus(predicate, {timeoutMs = 5000, intervalMs = 500} = {}) {
        if (this._cancellable.is_cancelled())
            throw this._cancelledError();

        const deadline = Date.now() + timeoutMs;
        let status = await this.getStatus();

        while (!predicate(status)) {
            if (this._cancellable.is_cancelled())
                throw this._cancelledError();
            if (Date.now() >= deadline)
                break;

            await this._delay(intervalMs);

            if (this._cancellable.is_cancelled())
                throw this._cancelledError();
            status = await this.getStatus();
        }

        return status;
    }

    /**
     * Bring Tailscale online if needed, preserving all existing preferences.
     */
    async ensureUp() {
        const status = await this.getStatus();
        if (status.running)
            return status;

        await this._run(['up']);
        const after = await this._waitForStatus(result => result.running);
        if (!after.running) {
            throw new TailscaleError(
                `Tailscale did not come online (state: ${after.backendState}). ` +
                'Check "tailscale up" or sign in to Tailscale.'
            );
        }
        return after;
    }

    /**
     * Turn on direct Tailscale mode with no exit node.
     */
    async turnOn() {
        const before = await this.getStatus();
        if (!before.running)
            await this._run(['up']);

        // "tailscale set" changes only the specified preference; unlike
        // "tailscale up --exit-node=..." it does not reset other settings.
        await this._run(['set', '--exit-node=']);

        const after = await this._waitForStatus(result => result.running && !result.activeExitNodeId);
        if (!after.running || after.activeExitNodeId) {
            throw new TailscaleError(
                `Tailscale did not enter direct mode (state: ${after.backendState}, ` +
                `exit node: ${after.activeExitNodeId || 'none'}).`
            );
        }
        return after;
    }

    /**
     * Bring Tailscale online and route traffic through the configured exit node.
     */
    async useExitNode(exitNode, allowLanAccess) {
        const node = exitNode ?? '';
        if (!node)
            throw new TailscaleError('No exit node configured. Set one in Tailscale Quick Toggle settings.');
        if (!isValidExitNode(node)) {
            throw new TailscaleError(
                'Invalid exit node setting. Use an IP address or DNS hostname containing only ' +
                'letters, digits, ".", "_", ":", and "-", starting with a letter or digit.'
            );
        }

        const before = await this.getStatus();
        if (!before.running)
            await this._run(['up']);

        await this._run([
            'set',
            `--exit-node=${node}`,
            `--exit-node-allow-lan-access=${allowLanAccess ? 'true' : 'false'}`,
        ]);

        const after = await this._waitForStatus(result => result.running && !!result.activeExitNodeId);
        if (!after.running || !after.activeExitNodeId) {
            throw new TailscaleError(
                `Exit node "${node}" did not become active (state: ${after.backendState}). ` +
                'Verify the exit node is reachable and advertised.'
            );
        }
        return after;
    }

    /**
     * Disconnect from the Tailscale network without stopping tailscaled.
     * "tailscale down" keeps the daemon running and preserves settings.
     */
    async turnOff() {
        await this._run(['down']);

        const after = await this._waitForStatus(result => !result.running);
        if (after.running) {
            throw new TailscaleError(
                `Tailscale is still connected (state: ${after.backendState}).`
            );
        }
        return after;
    }
}
