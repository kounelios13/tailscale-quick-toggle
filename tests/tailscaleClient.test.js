import GLib from 'gi://GLib';
import system from 'system';

import {
    TailscaleClient,
    TailscaleError,
    findExitNodePeer,
    formatErrorDetails,
    formatPeerLabel,
    isCancelledError,
    isValidExitNode,
    nodeIsKnownExitNode,
    stripCidr,
    suggestExitNode,
    validateExitNode,
} from '../tailscale-quick-toggle@mkcodergr.github.io/tailscaleClient.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(`Assertion failed: ${message}`);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected)
        throw new Error(`Assertion failed (${message}): expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function assertRejects(fn, check, message) {
    let threw = false;
    try {
        await fn();
    } catch (error) {
        threw = true;
        check(error);
    }
    if (!threw)
        throw new Error(`Expected rejection: ${message}`);
}

function makeStatusJson({
    backendState = 'Running',
    exitNodeStatus = null,
    peers = {},
} = {}) {
    return JSON.stringify({
        BackendState: backendState,
        ExitNodeStatus: exitNodeStatus,
        Peer: peers,
        Self: {HostName: 'workstation'},
    });
}

const SAMPLE_PEERS = {
    peerA: {
        ID: 'node-a',
        HostName: 'exit-alpha',
        DNSName: 'exit-alpha.tailnet.ts.net.',
        TailscaleIPs: ['100.64.0.10', 'fd7a:115c:a1e0::10'],
        Online: true,
        ExitNodeOption: true,
        ExitNode: false,
    },
    peerB: {
        ID: 'node-b',
        HostName: 'exit-beta',
        DNSName: 'exit-beta.tailnet.ts.net.',
        TailscaleIPs: ['100.64.0.20'],
        Online: true,
        ExitNodeOption: true,
        ExitNode: false,
    },
    regularPeer: {
        ID: 'node-c',
        HostName: 'nas-box',
        DNSName: 'nas-box.tailnet.ts.net.',
        TailscaleIPs: ['100.64.0.30'],
        Online: true,
        ExitNodeOption: false,
        ExitNode: false,
    },
};

const tests = [
    ['stripCidr and validateExitNode normalize and reject invalid inputs', async () => {
        assertEqual(stripCidr('100.64.0.10/32'), '100.64.0.10', 'IPv4 CIDR');
        assertEqual(stripCidr('fd7a:115c::10/128'), 'fd7a:115c::10', 'IPv6 CIDR');
        assertEqual(stripCidr('exit-alpha'), 'exit-alpha', 'hostname unchanged');

        const trimmed = validateExitNode('  100.64.0.10  ');
        assert(trimmed.valid, 'trimmed IPv4 should be valid');
        assertEqual(trimmed.value, '100.64.0.10', 'trimmed IPv4 value');

        for (const valid of ['100.64.0.10', 'fd7a:115c:a1e0::10', 'exit-alpha', 'exit-alpha.tailnet.ts.net'])
            assert(isValidExitNode(valid), `expected valid: ${valid}`);

        const invalidInputs = [
            '',
            '   ',
            '-flag',
            '--exit-node=foo',
            '100.64.0.10/32',
            'exit alpha',
            'node\nwhoami',
            '<b>node</b>',
            'node;rm',
            '/usr/bin/node',
            'a'.repeat(254),
        ];
        for (const bad of invalidInputs) {
            const res = validateExitNode(bad);
            assert(!res.valid && typeof res.error === 'string' && res.error.length > 0, `expected invalid: ${JSON.stringify(bad)}`);
        }
    }],

    ['getStatus strips CIDR suffixes and suggestExitNode returns valid bare IP', async () => {
        const client = new TailscaleClient({
            runner: async () => ({
                stdout: makeStatusJson({
                    exitNodeStatus: {
                        ID: '',
                        TailscaleIPs: ['100.64.0.10/32', 'fd7a:115c:a1e0::10/128'],
                    },
                    peers: SAMPLE_PEERS,
                }),
                stderr: '',
            }),
        });

        const status = await client.getStatus();
        assertEqual(status.activeExitNodeIps[0], '100.64.0.10', 'CIDR stripped from activeExitNodeIps');
        assertEqual(status.activeExitNode?.id, 'node-a', 'activeExitNode resolved via stripped IP');

        const suggested = suggestExitNode(status);
        assertEqual(suggested, '100.64.0.10', 'suggestExitNode strips CIDR');
        assert(isValidExitNode(suggested), 'suggested exit node passes validation');

        const peer = findExitNodePeer('  exit-alpha.tailnet.ts.net. ', status);
        assertEqual(peer?.id, 'node-a', 'findExitNodePeer matches normalized FQDN');
        assertEqual(formatPeerLabel(peer), 'exit-alpha (100.64.0.10)', 'formatPeerLabel');
        assert(nodeIsKnownExitNode('exit-alpha', status), 'known exit node by hostname');
        assert(!nodeIsKnownExitNode('nas-box', status), 'non-exit-node peer is not known exit node');
    }],

    ['useExitNode trims input, rejects invalid without spawning, and waits for target node', async () => {
        const calls = [];
        let statusPollCount = 0;

        const client = new TailscaleClient({
            runner: async args => {
                calls.push(args);
                if (args[0] === 'status') {
                    statusPollCount++;
                    // Poll 1: initial before-check (already on peerA).
                    // Poll 2: right after set (still transitioning on peerA).
                    // Poll 3: switched to requested peerB.
                    const activePeer = statusPollCount <= 2
                        ? {ID: 'node-a', TailscaleIPs: ['100.64.0.10/32']}
                        : {ID: 'node-b', TailscaleIPs: ['100.64.0.20/32']};
                    return {
                        stdout: makeStatusJson({exitNodeStatus: activePeer, peers: SAMPLE_PEERS}),
                        stderr: '',
                    };
                }
                return {stdout: '', stderr: ''};
            },
        });

        await assertRejects(
            () => client.useExitNode('--bad-flag', true),
            error => assert(error instanceof TailscaleError, 'TailscaleError on invalid node'),
            'invalid exit node'
        );
        assertEqual(calls.length, 0, 'invalid exit node must not invoke runner');

        const result = await client.useExitNode('  100.64.0.20  ', false);
        assertEqual(result.activeExitNode?.id, 'node-b', 'waited until requested peerB became active');
        assertEqual(statusPollCount, 3, 'polled past stale peerA until peerB became active');

        const setCall = calls.find(c => c[0] === 'set');
        assert(setCall !== undefined, 'tailscale set was called');
        assertEqual(setCall[1], '--exit-node=100.64.0.20', 'trimmed node passed to --exit-node');
        assertEqual(setCall[2], '--exit-node-allow-lan-access=false', 'allow-lan-access flag');
    }],

    ['turnOn, turnOff, and ensureUp issue expected commands', async () => {
        const calls = [];
        let running = false;
        let activeExit = null;

        const client = new TailscaleClient({
            runner: async args => {
                calls.push(args.join(' '));
                if (args[0] === 'up') {
                    running = true;
                } else if (args[0] === 'set' && args[1] === '--exit-node=') {
                    activeExit = null;
                } else if (args[0] === 'down') {
                    running = false;
                } else if (args[0] === 'status') {
                    return {
                        stdout: makeStatusJson({
                            backendState: running ? 'Running' : 'Stopped',
                            exitNodeStatus: activeExit,
                            peers: SAMPLE_PEERS,
                        }),
                        stderr: '',
                    };
                }
                return {stdout: '', stderr: ''};
            },
        });

        const direct = await client.turnOn();
        assert(direct.running && !direct.activeExitNodeId, 'turnOn enters direct mode');
        assert(calls.includes('up'), 'turnOn ran tailscale up when stopped');
        assert(calls.includes('set --exit-node='), 'turnOn cleared exit node via tailscale set');

        const stopped = await client.turnOff();
        assert(!stopped.running, 'turnOff stops connection');
        assert(calls.includes('down'), 'turnOff ran tailscale down');

        const up = await client.ensureUp();
        assert(up.running, 'ensureUp brings tailscale back up');
    }],

    ['friendly error mapping and formatErrorDetails', async () => {
        const client = new TailscaleClient({runner: async () => ({stdout: '{}', stderr: ''})});

        const permMsg = client._friendlyError('Access denied: check operator', ['set']);
        assert(permMsg.includes('tailscale set --operator=$USER'), 'operator guidance included');

        const daemonMsg = client._friendlyError('failed to connect to local tailscaled', ['status']);
        assert(daemonMsg.includes('tailscaled'), 'daemon guidance included');

        const errWithStderr = new TailscaleError('Command failed', {stderr: 'raw detail\n'});
        assertEqual(formatErrorDetails(errWithStderr), 'Command failed (stderr: raw detail)', 'formatErrorDetails with stderr');
        assertEqual(formatErrorDetails(new TailscaleError('Plain')), 'Plain', 'formatErrorDetails without stderr');
    }],

    ['cancellation rejects with normalized TailscaleError and cleans up timers', async () => {
        const preCancelled = new TailscaleClient({runner: async () => ({stdout: '{}', stderr: ''})});
        preCancelled.cancel();

        await assertRejects(
            () => preCancelled.getStatus(),
            error => {
                assert(error instanceof TailscaleError, 'pre-cancelled error is TailscaleError');
                assert(isCancelledError(error), 'isCancelledError is true');
            },
            'pre-cancelled getStatus'
        );

        const delayClient = new TailscaleClient({runner: async () => ({stdout: '{}', stderr: ''})});
        const start = Date.now();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            delayClient.cancel();
            return GLib.SOURCE_REMOVE;
        });

        await assertRejects(
            () => delayClient._delay(5000),
            error => assert(error instanceof TailscaleError && isCancelledError(error), 'cancelled delay error'),
            'cancelled _delay'
        );
        assert(Date.now() - start < 1000, 'cancelled delay resolved promptly');
    }],

    ['subprocess timeout and cancel terminate child process promptly', async () => {
        const sleepBin = GLib.find_program_in_path('sleep');
        if (!sleepBin)
            return;

        const timeoutClient = new TailscaleClient({binary: sleepBin, commandTimeoutMs: 120});
        const t0 = Date.now();
        await assertRejects(
            () => timeoutClient._run(['5']),
            error => {
                assert(error instanceof TailscaleError, 'timeout throws TailscaleError');
                assert(error.message.includes('timed out'), 'timeout error message mentions timed out');
            },
            'subprocess timeout'
        );
        assert(Date.now() - t0 < 2000, 'timeout terminated sleep promptly');

        const cancelClient = new TailscaleClient({binary: sleepBin, commandTimeoutMs: 5000});
        const t1 = Date.now();
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            cancelClient.cancel();
            return GLib.SOURCE_REMOVE;
        });
        await assertRejects(
            () => cancelClient._run(['5']),
            error => {
                assert(error instanceof TailscaleError, 'cancelled subprocess throws TailscaleError');
                assert(isCancelledError(error), 'cancelled subprocess sets cancelled=true');
            },
            'subprocess cancel'
        );
        assert(Date.now() - t1 < 2000, 'cancel terminated sleep promptly');
    }],
];

async function runAll() {
    let passed = 0;
    for (const [name, fn] of tests) {
        await fn();
        passed++;
        print(`PASS: ${name}`);
    }
    print(`\n${passed}/${tests.length} tests passed.`);
}

const loop = new GLib.MainLoop(null, false);
let exitCode = 0;

runAll()
    .catch(error => {
        exitCode = 1;
        console.error(`FAIL: ${error.message}`);
        if (error.stack)
            console.error(error.stack);
    })
    .finally(() => {
        loop.quit();
    });

loop.run();
system.exit(exitCode);
