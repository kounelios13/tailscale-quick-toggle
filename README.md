# Tailscale Quick Toggle — GNOME 46 extension

GNOME Shell 46 extension for controlling Tailscale from Quick Settings.

## What it does

- Adds a GSConnect-style expandable Quick Settings pill and panel indicator.
- Shows status text as the `QuickMenuToggle` subtitle (for example `Direct (no exit node)`, `Exit node: my-exit-node`, or `Off (disconnected)`).
- On errors, the pill shows a short `Error (open menu)` label while preserving the last known connection state; opening the menu shows the full wrapped error message, and details are also logged to the GNOME Shell journal with the prefix `[Tailscale Quick Toggle]`.
- Expanded menu provides three radio-style actions:
  - **Turn on (direct)** — runs `tailscale up` if needed, then `tailscale set --exit-node=` to keep Tailscale online without an exit node.
  - **Use Dedicated Exit Node** — runs `tailscale up` if needed, then `tailscale set --exit-node=<configured> --exit-node-allow-lan-access=<true|false>`. Disabled until a valid exit node is configured.
  - **Turn off (disconnect)** — runs `tailscale down`, which disconnects the node without stopping `tailscaled`.
- Preferences page (`prefs.js`, GTK 4 / libadwaita) configures:
  - exit node IP/hostname (live syntax validation, explicit **Apply** button, one-click **Use detected** suggestion from `tailscale status --json`, and a warning if not advertised as an exit node),
  - allow LAN access,
  - auto-connect on login (runs `tailscale up` only if disconnected; respects saved Tailscale preferences),
  - show in Quick Settings (pauses background polling when hidden),
  - status refresh interval (5–300 seconds).
- Uses asynchronous `Gio.Subprocess` calls with per-command timeouts and parses JSON in GJS; no `jq` dependency. The configured exit node is trimmed and validated as an IP address or DNS hostname before use.

## Layout

```
tailscale-quick-toggle/
├── .gitignore
├── Makefile                                           # check, test, schema, pack, install, clean
├── README.md
├── dist/                                              # packaged zip output (generated, gitignored)
├── tests/
│   └── tailscaleClient.test.js                        # GJS unit tests for TailscaleClient
└── tailscale-quick-toggle@mkcodergr.github.io/
    ├── metadata.json
    ├── extension.js                                   # Extension entry point (ESM)
    ├── prefs.js                                       # Root-level ExtensionPreferences
    ├── quickSettings.js                               # SystemIndicator + QuickMenuToggle
    ├── tailscaleClient.js                             # Async tailscale CLI wrapper
    └── schemas/
        ├── gschemas.compiled                          # compiled for symlink development (gitignored)
        └── org.gnome.shell.extensions.tailscale-quick-toggle.gschema.xml
```

## Prerequisites

- GNOME Shell 46 (verified on Pop!_OS 24.04 with GNOME Shell 46.0, GJS 1.80.2).
- `tailscale` CLI installed with `tailscaled` running. The extension prefers `/usr/bin/tailscale` or `/usr/local/bin/tailscale`, then falls back to `PATH`.
- If `tailscale set` is not permitted for your user, configure operator once (needs admin):

  ```bash
  sudo tailscale set --operator=$USER
  ```

## Build, validate, test, and package

From the `tailscale-quick-toggle` directory:

```bash
make check   # compile/validate GSettings schema, syntax-check JS/JSON, run GJS unit tests
make pack    # build dist/tailscale-quick-toggle@mkcodergr.github.io.shell-extension.zip
```

Under the hood, `make pack` runs `gnome-extensions pack` with `--extra-source=quickSettings.js --extra-source=tailscaleClient.js` (because `gnome-extensions pack` only auto-includes `metadata.json`, `extension.js`, `prefs.js`, and the schema XML). `gnome-extensions install` compiles the bundled schema during installation; `make schema` compiles `schemas/gschemas.compiled` for symlink-based development.

## Install and enable

From the `tailscale-quick-toggle` directory:

```bash
make install

# On X11: Alt+F2, type r, press Enter. On Wayland: log out and back in.
gnome-extensions enable tailscale-quick-toggle@mkcodergr.github.io

# Open preferences
gnome-extensions prefs tailscale-quick-toggle@mkcodergr.github.io
```

For development, a symlink into `~/.local/share/gnome-shell/extensions/` works instead of installing the zip; run `make schema` after schema changes and restart the shell or re-enable the extension.

## Troubleshooting

- **Watch extension logs** (full error message and any `tailscale` stderr are logged with `[Tailscale Quick Toggle]`):

  ```bash
  journalctl -f -o cat /usr/bin/gnome-shell | grep -i "Tailscale Quick Toggle"
  ```

- **Full menu error**: if the pill shows `Error (open menu)`, open the Quick Settings pill menu to read the wrapped error text.
- **Permission denied by tailscaled**: run `sudo tailscale set --operator=$USER` once, then retry the action. The extension never invokes `sudo` itself.
- **Tailscale daemon not running / unreachable**: verify the service and node state:

  ```bash
  systemctl status tailscaled
  tailscale status
  ```

- **Exit node setting invalid**: use an IP address or DNS hostname (letters, digits, `.`, `_`, `:`, and `-`; must start with a letter or digit, no CIDR `/32` suffix). Find advertised exit-node peers with:

  ```bash
  tailscale status --json | jq -r '.Peer[] | select(.ExitNodeOption == true) | [.HostName, .TailscaleIPs[0]] | @tsv'
  ```

- **Exit node action disabled**: open preferences, enter a valid exit node (or click **Use detected**), and apply it. The action stays disabled while empty or invalid.
- **Verify current Tailscale state**:

  ```bash
  tailscale status --json | jq -r '.BackendState, (.ExitNodeStatus // "no exit node")'
  ```

## Uninstall

```bash
gnome-extensions disable tailscale-quick-toggle@mkcodergr.github.io
gnome-extensions uninstall tailscale-quick-toggle@mkcodergr.github.io
```

Optionally remove the extension's saved settings:

```bash
dconf reset -f /org/gnome/shell/extensions/tailscale-quick-toggle/
```

## Notes

- `tailscale set` is used for exit-node changes instead of `tailscale up --exit-node=...`, because `tailscale up` with flags resets unspecified settings.
- `tailscale down` disconnects from the tailnet while leaving `tailscaled` running.
- The extension invokes `tailscale` directly and is self-contained (no external wrapper scripts or `jq` required).
- Build artifacts (`dist/` and `schemas/gschemas.compiled`) are listed in `.gitignore`.
