# Tailscale Quick Toggle — GNOME 46 extension

GNOME Shell 46 extension for controlling Tailscale from Quick Settings.

## What it does

- Adds a GSConnect-style expandable Quick Settings pill and panel indicator.
- Shows status text as the `QuickMenuToggle` subtitle (for example `Direct (no exit node)`, `Exit node: my-exit-node`, or `Off (disconnected)`).
- On errors, the pill shows a short `Error (open menu)` label; opening the menu shows the full wrapped error message, and details are also logged to the GNOME Shell journal with the prefix `[Tailscale Quick Toggle]`.
- Expanded menu provides three radio-style actions:
  - **Turn on (direct)** — runs `tailscale up` if needed, then `tailscale set --exit-node=` to keep Tailscale online without an exit node.
  - **Use Dedicated Exit Node** — runs `tailscale up` if needed, then `tailscale set --exit-node=<configured> --exit-node-allow-lan-access=<true|false>`. Disabled until an exit node is configured.
  - **Turn off (disconnect)** — runs `tailscale down`, which disconnects the node without stopping `tailscaled`.
- Preferences page (`prefs.js`, GTK 4 / libadwaita) configures:
  - exit node IP/hostname (auto-detected from `tailscale status --json` when empty, editable, with a warning when not advertised as an exit node),
  - allow LAN access,
  - auto-connect on login (runs `tailscale up` only if disconnected; respects saved Tailscale preferences),
  - show in Quick Settings,
  - status refresh interval (5–300 seconds).
- Uses asynchronous `Gio.Subprocess` calls and parses JSON in GJS; no `jq` dependency. The configured exit node is validated as an IP address or DNS hostname before use.

## Layout

```
tailscale-quick-toggle/
├── .gitignore
├── README.md
├── dist/                                              # packaged zip output (generated, gitignored)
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

## Build, validate, and package

```bash
cd tailscale-quick-toggle/tailscale-quick-toggle@mkcodergr.github.io
glib-compile-schemas --strict --dry-run schemas/
glib-compile-schemas schemas/
node --input-type=module --check < extension.js
node --input-type=module --check < prefs.js
node --input-type=module --check < quickSettings.js
node --input-type=module --check < tailscaleClient.js
gnome-extensions pack --force \
  --out-dir=../dist \
  --extra-source=quickSettings.js \
  --extra-source=tailscaleClient.js \
  --schema=schemas/org.gnome.shell.extensions.tailscale-quick-toggle.gschema.xml \
  .
```

`gnome-extensions pack` only auto-includes `metadata.json`, `extension.js`, `prefs.js`, and the schema XML; the extra JS modules must be passed with `--extra-source`. `gnome-extensions install` compiles the bundled schema during installation. The source directory also keeps a compiled `schemas/gschemas.compiled` for symlink-based development.

## Install and enable

From the `tailscale-quick-toggle` directory:

```bash
gnome-extensions install --force \
  dist/tailscale-quick-toggle@mkcodergr.github.io.shell-extension.zip

# On X11: Alt+F2, type r, press Enter. On Wayland: log out and back in.
gnome-extensions enable tailscale-quick-toggle@mkcodergr.github.io

# Open preferences
gnome-extensions prefs tailscale-quick-toggle@mkcodergr.github.io
```

For development, a symlink into `~/.local/share/gnome-shell/extensions/` works instead of installing the zip; compile schemas after changes and restart the shell or re-enable the extension.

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

- **Exit node setting invalid**: use an IP address or DNS hostname (letters, digits, `.`, `_`, `:`, and `-`; must start with a letter or digit). Find advertised exit-node peers with:

  ```bash
  tailscale status --json | jq -r '.Peer[] | select(.ExitNodeOption == true) | [.HostName, .TailscaleIPs[0]] | @tsv'
  ```

- **Exit node action disabled**: open preferences and set an exit node (or let prefs auto-detect it from `tailscale status --json`). The action stays disabled while the setting is empty.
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
- The extension calls `tailscale` directly; the standalone `tailscale-exit` CLI from CARM-8 remains separate.
- Build artifacts (`dist/` and `schemas/gschemas.compiled`) are listed in `.gitignore`.
