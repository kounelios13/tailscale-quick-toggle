import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const LOG_PREFIX = '[Tailscale Quick Toggle]';
const EXIT_NODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;
const TRUSTED_TAILSCALE_PATHS = ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];
const DEFAULT_COMMAND_TIMEOUT_MS = 15000;

/**
 * Error thrown for Tailscale CLI failures with a user-facing message.
 */
export class TailscaleError extends Error {
    constructor(message, {stderr = '', exitCode = null, cancelled = false} = {}) {
        super(message);
        this.name = 'TailscaleError';
        this.stderr = stderr;
        this.exitCode = exitCode;
        this.cancelled = cancelled;
    }
}

export function isCancelledError(error) {
    if (error?.cancelled === true)
        return true;
    return error instanceof GLib.Error &&
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

export function formatErrorDetails(error) {
    const message = error instanceof Error ? error.message : String(error);
    const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
    return stderr ? `${message} (stderr: ${stderr})` : message;
}

export function logExtensionError(context, error) {
    const details = formatErrorDetails(error);
    const prefix = context ? `${LOG_PREFIX} ${context}: ` : `${LOG_PREFIX} `;
    console.error(`${prefix}${details}`);
}

export function stripCidr(value) {
    return String(value ?? '').replace(/\/\d+$/, '');
}

function cleanNodeValue(value) {
    return stripCidr(value).trim().toLowerCase().replace(/\.$/, '');
}

export function normalizeExitNode(value) {
    return typeof value === 'string' ? value.trim() : '';
}

export function validateExitNode(raw) {
    const value = normalizeExitNode(raw);
    if (!value) {
        return {
            value: '',
            valid: false,
            error: 'No exit node configured. Set one in Tailscale Quick Toggle settings.',
        };
    }

    if (!EXIT_NODE_PATTERN.test(value)) {
        return {
            value,
            valid: false,
            error: 'Invalid exit node setting. Use an IP address or DNS hostname containing only ' +
                'letters, digits, ".", "_", ":", and "-", starting with a letter or digit.',
        };
    }

    return {value, valid: true, error: null};
}

export function isValidExitNode(value) {
    return validateExitNode(value).valid;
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
 * Find the matching exit-node peer for a configured node value, or null.
 */
export function findExitNodePeer(node, status) {
    const normalized = normalizeExitNode(node);
    if (!normalized || !status)
        return null;

    const peerMatch = (status.exitNodePeers ?? []).find(peer => nodeMatchesPeer(normalized, peer));
    if (peerMatch)
        return peerMatch;

    const active = status.activeExitNode;
    if (active && nodeMatchesPeer(normalized, active))
        return active;

    const needle = cleanNodeValue(normalized);
    if ((status.activeExitNodeIps ?? []).some(ip => cleanNodeValue(ip) === needle)) {
        return active ?? {
            id: status.activeExitNodeId ?? '',
            hostname: '',
            dnsName: '',
            ips: status.activeExitNodeIps ?? [],
            online: true,
            exitNodeOption: true,
            exitNode: true,
        };
    }

    return null;
}

/**
 * True when the configured value matches a peer that advertises itself as an
 * exit node (or matches the currently active exit node).
 */
export function nodeIsKnownExitNode(node, status) {
    return findExitNodePeer(node, status) !== null;
}

/**
 * Suggest a clean (CIDR-free) exit-node address from a parsed status object.
 */
export function suggestExitNode(status) {
    if (!status)
        return null;

    const active = status.activeExitNode;
    const activeAddress = status.activeExitNodeIps?.[0] ||
        active?.ips?.[0] ||
        active?.dnsName ||
        active?.hostname;
    if (activeAddress)
        return stripCidr(activeAddress);

    const firstPeer = status.exitNodePeers?.[0];
    const peerAddress = firstPeer?.ips?.[0] ||
        firstPeer?.dnsName ||
        firstPeer?.hostname;
    return peerAddress ? stripCidr(peerAddress) : null;
}

export function formatPeerLabel(peer) {
    if (!peer)
        return '';
    const address = peer.ips?.[0] || peer.dnsName || peer.hostname || peer.id || '';
    return peer.hostname && address && peer.hostname !== address
        ? `${peer.hostname} (${address})`
        : address;
}

function findTailscaleBinary() {
    for (const path of TRUSTED_TAILSCALE_PATHS) {
        if (GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE))
            return path;
    }
    return GLib.find_program_in_path('tailscale') || 'tailscale';
}

/**
 * Async wrapper around the Tailscale CLI. Never blocks the GNOME Shell UI.
 */
export class TailscaleClient {
    constructor({binary = null, runner = null, commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS} = {}) {
        this._binary = binary ?? findTailscaleBinary();
        this._runner = runner;
        this._commandTimeoutMs = commandTimeoutMs;
        this._cancellable = new Gio.Cancellable();
    }

    cancel() {
        this._cancellable.cancel();
    }

    _cancelledError() {
        return new TailscaleError('Operation cancelled', {cancelled: true});
    }

    _run(args, {timeoutMs = this._commandTimeoutMs} = {}) {
        if (this._cancellable.is_cancelled())
            return Promise.reject(this._cancelledError());

        if (this._runner) {
            return Promise.resolve()
                .then(() => this._runner(args, {
                    cancellable: this._cancellable,
                    timeoutMs,
                }))
                .catch(error => {
                    if (isCancelledError(error))
                        throw this._cancelledError();
                    throw error;
                });
        }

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

            const cmdCancellable = new Gio.Cancellable();
            let timeoutId = 0;
            let parentCancelId = 0;
            let timedOut = false;
            let cancelled = false;

            const clearTimeoutSource = () => {
                if (timeoutId) {
                    GLib.source_remove(timeoutId);
                    timeoutId = 0;
                }
            };

            const terminateProcess = () => {
                try {
                    proc.force_exit();
                } catch {
                    // Process may have already exited.
                }
            };

            parentCancelId = this._cancellable.connect(() => {
                // Never disconnect parentCancelId from inside its own callback (deadlocks in GJS).
                parentCancelId = 0;
                cancelled = true;
                clearTimeoutSource();
                terminateProcess();
                cmdCancellable.cancel();
            });

            if (this._cancellable.is_cancelled()) {
                cancelled = true;
                if (parentCancelId) {
                    this._cancellable.disconnect(parentCancelId);
                    parentCancelId = 0;
                }
                terminateProcess();
                reject(this._cancelledError());
                return;
            }

            if (timeoutMs > 0) {
                timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                    timeoutId = 0;
                    timedOut = true;
                    terminateProcess();
                    cmdCancellable.cancel();
                    return GLib.SOURCE_REMOVE;
                });
            }

            proc.communicate_utf8_async(null, cmdCancellable, (p, res) => {
                clearTimeoutSource();
                if (parentCancelId) {
                    this._cancellable.disconnect(parentCancelId);
                    parentCancelId = 0;
                }

                let ok, stdout, stderr;
                try {
                    [ok, stdout, stderr] = p.communicate_utf8_finish(res);
                } catch (error) {
                    if (cancelled || this._cancellable.is_cancelled()) {
                        reject(this._cancelledError());
                    } else if (timedOut) {
                        const seconds = Math.max(1, Math.round(timeoutMs / 1000));
                        reject(new TailscaleError(
                            `tailscale ${args[0]} timed out after ${seconds}s.`
                        ));
                    } else if (isCancelledError(error)) {
                        reject(this._cancelledError());
                    } else {
                        reject(new TailscaleError(`tailscale ${args[0]} failed: ${error.message}`));
                    }
                    return;
                }

                if (cancelled || this._cancellable.is_cancelled()) {
                    reject(this._cancelledError());
                    return;
                }

                if (timedOut) {
                    const seconds = Math.max(1, Math.round(timeoutMs / 1000));
                    reject(new TailscaleError(
                        `tailscale ${args[0]} timed out after ${seconds}s.`
                    ));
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
            ips: (peer.TailscaleIPs ?? []).map(stripCidr),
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
        const rawExitNodeId = exitNodeStatus?.ID ?? '';
        const activeExitNodeIps = (exitNodeStatus?.TailscaleIPs ?? []).map(stripCidr);
        const activeExitNode = rawExitNodeId || activeExitNodeIps.length
            ? peers.find(peer =>
                (rawExitNodeId && peer.id === rawExitNodeId) ||
                peer.ips.some(ip => activeExitNodeIps.includes(ip))
            ) ?? null
            : null;
        const activeExitNodeId = rawExitNodeId || activeExitNode?.id || '';

        const backendState = data.BackendState || 'Unknown';
        const running = backendState === 'Running';
        const hasExitNode = Boolean(activeExitNodeId || activeExitNodeIps.length);

        return {
            backendState,
            running,
            mode: running ? (hasExitNode ? 'exit-node' : 'direct') : 'off',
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

    async _ensureRunning() {
        const before = await this.getStatus();
        if (!before.running)
            await this._run(['up']);
        return before;
    }

    _matchesActiveExitNode(node, status) {
        if (!status?.running || !status.activeExitNodeId)
            return false;
        if (status.activeExitNode && nodeMatchesPeer(node, status.activeExitNode))
            return true;

        const needle = cleanNodeValue(node);
        if ((status.activeExitNodeIps ?? []).some(ip => cleanNodeValue(ip) === needle))
            return true;

        return cleanNodeValue(status.activeExitNodeId) === needle || !status.activeExitNode;
    }

    /**
     * Bring Tailscale online if needed, preserving all existing preferences.
     */
    async ensureUp() {
        const before = await this.getStatus();
        if (before.running)
            return before;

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
        await this._ensureRunning();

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
        const validation = validateExitNode(exitNode);
        if (!validation.valid)
            throw new TailscaleError(validation.error);

        const node = validation.value;
        await this._ensureRunning();

        await this._run([
            'set',
            `--exit-node=${node}`,
            `--exit-node-allow-lan-access=${allowLanAccess ? 'true' : 'false'}`,
        ]);

        const after = await this._waitForStatus(result => this._matchesActiveExitNode(node, result));
        if (!this._matchesActiveExitNode(node, after)) {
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
