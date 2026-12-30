<div align="center">

# DS Harness Cloud

**Multi-device without sync · A whole new way to use DSH · A cloud-enhanced client**

![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011-0078D4)
![Electron](https://img.shields.io/badge/Electron-44.11.5-47848F)
![Version](https://img.shields.io/badge/version-1.2.25-2ea44f)

</div>

**[English](README.en.md)** | [简体中文](README.md) | [Changelog](CHANGELOG.md)

---

## Table of Contents

- [What it is](#what-it-is)
- [Why it exists (design motivation)](#why-it-exists-design-motivation)
- [Key features & advantages](#key-features--advantages)
- [Feature overview](#feature-overview)
- [Differences from the official desktop](#differences-from-the-official-desktop)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Usage and settings](#usage-and-settings)
- [Configuration](#configuration)
- [Notes](#notes)
- [FAQ](#faq)
- [Development & testing](#development--testing)
- [Contributing](#contributing)
- [About us](#about-us)
- [Acknowledgements & license](#acknowledgements--license)

## What it is

DS Harness Cloud (DSHC) is a cloud-enhanced desktop client for DSH (DeepSeek Harness): multi-device without sync — a whole new way to use DSH.

Its biggest difference from the official desktop app is that **the client does not run a DSH backend on your local machine**. Sessions, workspaces, plugins, model settings, and memory all live on your own **DSH terminal** (a NAS or PC that stays online 24/7). The client handles only these things:

- Loading the official DSH frontend locally (`dsh-app://app/`).
- Forwarding API, plugin, and WebSocket requests to the terminal with the device's identity.
- Adding the desktop experience: tray residency, system notifications, launch at login, auto-update, and self-healing.
- Lending this machine's screen, keyboard/mouse, and app-launch abilities to the terminal when needed.

"Cloud" in the name means *data stays on the terminal, while clients connect from anywhere*. **This project provides no cloud service of its own and performs no server-side data collection.**

### More than a window — an entry point on this machine

Besides displaying the UI, the client lets the terminal reach capabilities that are local to this PC:

| What the terminal wants to do on this PC | How it works |
|---|---|
| Run commands and read/write files (SSH / exec-host) | Fill in the optional SSH username and port under Settings → Connection. When the client pairs, it generates its own key pair and opens a reverse SSH tunnel; the terminal connects with `ssh <hostname>` |
| Screenshot, move/click the mouse, type text, send key combinations, launch apps | The desktop-control helper starts on demand; tasks are dispatched by device name |
| Open a delivered file | Local file bridge: download to this machine, open with the default app, reveal in folder, or copy the local path |
| Browse a webpage in the sidebar | Built-in isolated browser (a `<webview>` with leases) |

In short: **sessions, plugins, and models stay on the terminal; command execution, desktop, files, and browser come from this PC.** These abilities require the client on this machine to be running and online. Desktop control also requires Windows to be signed in and unlocked, and SSH requires the local `sshd` service to be running. They act only on this machine that you explicitly configured and authorized — not remote desktop, and never involving other computers.

### What it is not

- ❌ Not DSH itself — it bundles no models, accounts, or API keys.
- ❌ Not remote desktop — desktop control is a toolset for the operator (screenshot, mouse, keyboard, launch apps).
- ❌ Does not sync `.dsh` to every PC — the client never reads or writes a local `.dsh`.

## Why it exists (design motivation)

In the agent era, the most valuable things aren't the models — they're the `.dsh` folders on each of your computers: sessions, memory, and plugins. Spread across several machines, switching PCs feels like switching to a different person.

Pulling them together means backing up, syncing, and copying `.dsh` — tedious work that can also lose sessions or corrupt files if done by hand. The official web UI is reachable anywhere, but lacks many desktop features.

So we flipped the model: **deploy once, connect from anywhere.**

- **Keep a single backend.** Put sessions, memory, plugins, and model settings on one stable, always-on DSH terminal. No more copying back and forth, and none of the data loss that copying can cause.
- **The client is just an entry point.** On any PC, install a small client and connect to that terminal — a desktop at the office, a laptop on a trip, a home PC. All of them show the same sessions and memory.
- **Keep the feature set nearly complete.** UI and interaction come from the official frontend and official preload: sessions, workspaces, plugins, skills, model settings, uploads/downloads, shortcuts, clipboard, and system notifications are all there. When needed, the client can also reach this PC's desktop, local files, and SSH channel.
- **Less maintenance.** Pair once, then automatic login, automatic LAN/public route selection, and auto-update — with automatic rollback if an update fails.

In one sentence: **the terminal stores and thinks; the client brings it to every PC in front of you.**

## Key features & advantages

| Feature | Description |
|---|---|
| One shared dataset across devices | Sessions, workspaces, plugins, and memory live on the terminal; every PC sees the same content — no syncing needed |
| Business operations match the official desktop | Official frontend + official preload; sessions, workspaces, plugins, model settings, uploads/downloads, shortcuts, clipboard, and drag-and-drop all work |
| Device pairing | One-time pairing code exchanged for a long-lived device token; the terminal stores only its hash and you can revoke it anytime |
| Per-device tunnel key | On first pairing, an Ed25519 key pair is generated locally with `ssh-keygen`; the private key never leaves the machine, only the public key is sent to the terminal for authorization. Revoking a device also revokes its key |
| Code-free login | Paste a DSH login link containing `?token=` to issue a device token |
| Auto routing | Prefers LAN, falls back to public automatically if unreachable; can also be pinned manually |
| Maintenance-free login state | Cookies are cached per origin; changing networks or terminal addresses does not require re-pairing |
| Desktop notifications | Turn completed/failed, scheduled task completed/failed; title is the session title and body is a fixed status message |
| Desktop control | Screenshot, click, double-click, move, scroll, Unicode/Chinese input, key combinations, launch apps |
| Auto-update | SHA-256 verification, atomic directory swap, startup health checks, automatic rollback on failure |
| Self-healing | Main-process startup failure rolls back, bounded recovery for blank/crashed renderers, local reconnect page |
| Local file bridge | Click a delivered file to download it and open with the default app; right-click for "Reveal in folder", "Open with default app", "Copy file path", or "Save as" — path semantics follow the local copy |
| Download manager | A dedicated window with progress and speed, pause/resume/cancel, reveal in folder, and one-click cleanup of finished records |
| Separate data directory | Can be installed alongside the official desktop app without interfering with it |

## Feature overview

### Business operations identical to the official desktop

- **Interface**: `frontend-dist/` is the official frontend of the same version as the terminal; menus, shortcuts, and title bar come from the official preload.
- **Business**: Sessions, workspaces, plugins, skills, model settings, permissions/approvals, uploads/downloads, and previews all use the official DSH API on the terminal. Operation is identical to the official desktop, with no missing UI features due to being remote.
- **Local interaction**: Save-as dialogs, reading clipboard images, dragging files in and out, shortcut editing, window controls, and system theme are wired through the official preload's channels (all channels used on Windows are implemented). The local path picker is disabled by default (a remote backend cannot read local paths, so files are uploaded as bytes); set `DSH_CLOUD_LOCAL_FS_BRIDGE=1` explicitly if you need local path semantics.
- **The only difference is where the backend lives**: the official desktop runs DSH Host locally; DS Harness Cloud connects to a terminal.

### Connection and multi-machine

- On first run, enter a DSH terminal address in the pairing window and pair with a one-time pairing code or a `?token=` login link. Afterwards you can separately set the public address, LAN address, and optional reverse-tunnel SSH username and port in Settings (leaving SSH unset does not affect the web UI or sessions).
- The long-lived device token is stored locally; the terminal stores only its SHA-256 hash. It can be revoked or renamed on the terminal side.
- LAN reachability is probed at startup and on page load: use LAN if reachable, otherwise public; it re-selects automatically when switching.
- Login cookies are cached separately for LAN and public, so moving between networks does not require re-pairing.

### Desktop experience

- Tray residency: closing the window minimizes to the tray (can be turned off); launch at login supported.
- System notifications: conversation turn completed/failed, scheduled task completed/failed; click to return to the main window; notifications and sound can be toggled independently.
- Settings window: General / Connection / System / About.
- Hardware acceleration (GPU) enabled by default, switchable anytime.
- Remembers window position, size, and maximized state.
- Local file bridge: clicking a delivered file downloads it to this machine's Downloads folder and opens it with the default app.
- Download manager: open the dedicated window from the download card or the tray/Application menu; see progress and speed, pause / resume / cancel, reveal in folder, and clear finished records.

### Desktop control (Windows)

The terminal sends tasks via tools, and the client starts the Windows desktop helper only when needed:

- Capabilities: screenshot, single click, double click, move, scroll, text input (including Chinese), key combinations, launch apps.
- Screenshots are returned to the model directly as images, without a manual file-read step.
- The client pulls tasks by long polling — **no inbound ports are opened**.
- After tasks finish, the helper exits automatically after about 60 seconds idle; the terminal can also stop it actively at any time.

### Update and self-healing

- Auto-update state machine: check → download → verify → prepare → install.
- Update packages are SHA-256 verified; installation backs up first and swaps atomically, restoring immediately on failure.
- A new version must pass two health checks ("page loaded" + "boot request received") or it rolls back automatically.
- Main process bootstrap: if `main.js` fails to load, it rolls back to the previous version and restarts.
- Renderer recovery: after blank screen or crash, a bounded number of retries; when exhausted, a local recovery page offers reload / auto-routing / LAN / public reconnection.

### Security and privacy

- Main window navigation is restricted to `dsh-app://app`; external links are handed to the system browser and only `http(s)` is allowed.
- Permissions are denied by default, except necessary media (audio only) and same-origin clipboard write.
- Logs are redacted before writing (Cookie, Authorization, tokens, secrets, API keys, etc.) and rotated at 8 MB.
- Crash dumps are written locally only, never uploaded.
- Sidebar browser uses leases + isolated partitions; guests cannot download, request permissions, or send credentials.
- Does not read or write `.dsh` on the terminal — communicates over network interfaces only.

## Differences from the official desktop

| Item | Official desktop | DS Harness Cloud |
|---|---|---|
| UI & business operations | Official | Same official frontend + official preload, business requests forwarded in full — **fully preserved** |
| DSH Host | Local machine | Your DSH terminal (NAS / server) |
| Command execution, file read/write, adding a local folder as a workspace | Local machine | By default on the terminal; to operate this PC, register it as an execution host via official exec-host (SSH), using the client's reverse tunnel |
| Screen, mouse, keyboard | DSH Computer use (when host platform is Windows / macOS) | Client's built-in desktop control, dispatched by device name from the terminal and started on demand |
| Auto-update | Official update source | `latest.json` and update packages on your own terminal |

So "local client business operation capability" splits into two layers:

- **Business operations in the UI**: yes, fully preserved — same official frontend, same official APIs.
- **Native local execution**: commands and files go through official exec-host (SSH); desktop manipulation uses the client's built-in tools. Neither modifies the official frontend, but both require the client to be online and connected to the target PC, and desktop control is **not the same tool** as official Computer use (it lacks CUA's accessibility tree and per-application grants).

## Architecture

![Architecture](docs/architecture.png)

```mermaid
flowchart LR
    subgraph PC["Windows PC"]
        UI["Official DSH frontend<br/>dsh-app://app"]
        PROXY["Local loopback proxy<br/>127.0.0.1:random port"]
        HELP["Desktop helper<br/>pc-helper.ps1"]
    end

    subgraph TERM["DSH Terminal (NAS / server)"]
        PLUG["brain-native-shell plugin"]
        WEB["DSH Web server"]
    end

    UI -->|"/api, /plugins, WebSocket"| PROXY
    PROXY -->|"rewrite Origin + add Cookie"| WEB
    HELP -->|"long polling /pc/poll"| WEB
    PLUG --> WEB
```

How a single session flows:

1. The main window loads the official frontend synced from the terminal at `dsh-app://app/`; menus, shortcuts, and title bar come from the official `preload`.
2. `/api`, `/plugins`, and WebSocket requests from the page reach the local loopback proxy first; the proxy rewrites `Origin` to the terminal origin, attaches the login cookie, and forwards them to the terminal.
3. The login cookie is obtained from the terminal's `/__brain_shell__/boot` with the device token; the device token exists only on this machine.
4. When the terminal wants to operate this PC, it puts jobs into the control queue; the client pulls them by long polling, executes them, and posts results back.
5. The update manifest (`latest.json`) and update packages are served by the terminal plugin; the client verifies SHA-256 and swaps atomically.
6. If reverse SSH is configured, the client maintains a tunnel (mapping local port 22 to a random port on the terminal) so the terminal can connect with `ssh <hostname>`. The tunnel private key is generated per device locally, and revoking the device removes its public key from the terminal.

In one line: **cookies are rewritten at the local proxy, the token lives on the client, and content and context stay on the terminal.**

## Quick start

### What you need

| Item | Requirement |
|---|---|
| Terminal | A machine that can run DSH, reachable over LAN or public network |
| Terminal plugin | The companion `brain-native-shell` plugin (pairing / update / control queue / notifications) |
| PC | Windows 10 / 11 x64 |
| Runtime | No preinstalled Node.js needed; the client obtains Electron 44.11.5 (~150 MB) and verifies SHA-256 |

### 1. Install the companion plugin on the DSH terminal

This repository's `plugins/brain-native-shell/` is the companion plugin. Put it in a location readable by the terminal and add an entry to DSH's plugin config (`cordis.patch.yml`):

```yaml
- insert:
    - id: brain-native-shell
      name: "file:///absolute/path/to/brain-native-shell/index.mjs"
      config:
        sharedSecret: "<admin shared secret>"              # Required by the plugin; used only for admin endpoints
        publicOrigin: "https://dsh.example.com"            # Address clients use to reach the terminal (not SSH)
        deviceStore: "/absolute/path/to/brain-devices.json"
        updatesDir: "/absolute/path/to/updates"           # Holds latest.json and update packages
        tunnelSshTarget: "user@dsh.example.com"           # Optional: SSH target for authorizing client tunnel public keys at pairing
        tunnelSshPort: "22"                                # Optional: SSH port of the target above
        allowLegacySecret: false                          # Accept device tokens only (recommended)
```

Restart DSH after changing the config. Endpoints provided by the plugin:

| Endpoint | Purpose |
|---|---|
| `POST /__brain_shell__/pair` | Exchanges a one-time pairing code for a device token, and authorizes the client's `tunnelPublicKey` into `authorized_keys` |
| `POST /__brain_shell__/pair/by-token` | Exchanges a DSH login link for a device token; also handles `tunnelPublicKey` |
| `POST /__brain_shell__/boot` | Client bootstrap: returns the injections needed to establish a login cookie |
| `POST /__brain_shell__/pc/poll` / `pc/result` | Task queue and result callback for desktop control |
| `GET /__brain_shell__/update/manifest` / `package` | Auto-update manifest and update packages |

### 2. Install the client

Get installers from the repository's Releases (if a Release for the version isn't published yet, build one yourself as described under [Development & testing](#development--testing)).

**Option A: Offline installer (recommended)**

Download `DS-Harness-Cloud-Setup-<version>.exe` and run it through the wizard. It installs to `%LOCALAPPDATA%\Programs\DS Harness Cloud` by default and does not require administrator rights.

**Option B: Lightweight archive**

Download `DS-Harness-Cloud-v2.zip`, extract it completely, and run the setup script inside. The script downloads the Electron runtime, verifies its SHA-256, and assembles it in place.

> ⚠️ Do not install into `C:\Program Files`: auto-update rewrites `resources/app` inside the install directory, and regular users do not have write permission there.

### 3. Pair with the terminal

On first launch, a pairing window opens with two options:

- **Pairing code**: In a DSH session on the terminal, ask the model to call the `brain_devices` tool (`action: "code"`), then enter the one-time code. By default it is valid for 10 minutes and can be used only once.
- **Login link**: Paste the DSH login link from the terminal's startup log (like `https://<your-terminal>/?token=...`) into the pairing window; the terminal issues a device token directly.

Once paired, the device token stays on this machine and you never need to pair again. At this point the web UI and sessions already work. **The reverse SSH tunnel is optional**: if you want the terminal to operate this PC via `ssh <hostname>`, go to Settings → Connection → Reverse Tunnel SSH Settings, enter the SSH username and port and save, then run "Device pairing…" once more. The client generates its own local key pair, reports the public key, and brings up the tunnel.

### 4. Start using it

After pairing, the client loads the DSH interface automatically. Open the computer and it is ready to use; closing the window minimizes it to the tray by default (configurable in Settings).

## Usage and settings

Both the tray menu and the title-bar "Application" menu can open client settings:

| Group | Contents (as of v1.2.4) |
|---|---|
| General | Launch at login, minimize to tray when closing the window, "Open DSH settings" (opens DSH's own settings) |
| Connection | Public address, LAN address (Save addresses), current terminal address display, Reverse Tunnel SSH Settings (SSH username / port, optional), route selection (Auto / LAN only / Public only), Reconnect now, Open in browser |
| System | Chrome hardware acceleration, current GPU status (View GPU status), auto-download updates, update status (Check for updates / Install update), task notifications, notification sound, desktop control helper status, Device pairing…, Restart client |
| About | Client version, Electron version, platform, device pairing status, device info, last automatic rollback, config / log / crash-dump folders (open folder buttons), About us (Bilibili / GitHub links) |

Device management on the terminal side:

- `brain_devices` tool: `code` (generate pairing code), `list` (list devices), `status` (online status and versions), `revoke` (revoke — also revokes the device's tunnel public key), `rename`, and `tunnel-ssh-target` (view/set the terminal's SSH key-authorization target).
- After revocation, that device's next request immediately returns 401 and it must pair again.

## Configuration

### Client environment variables

| Variable | Effect |
|---|---|
| `DSH_CLOUD_USER_DATA` | Override the user data directory (default `%APPDATA%\dsh-brain-native`) |
| `DSH_BRAIN_USER_DATA` | Legacy alias, same effect |
| `DSH_CLOUD_SOFTWARE_GL=1` | Disable GPU acceleration and use software rendering (for artifacts/driver issues) |
| `DSH_NATIVE_NO_SANDBOX=1` | Disable the Electron sandbox, for troubleshooting only |
| `DSH_BRAIN_ALLOW_MULTI_INSTANCE=1` | Allow multiple instances (debugging) |
| `DSH_CLOUD_E2E=1` | Open a loopback test control endpoint, for automated tests only |
| `DSH_CLOUD_ALLOW_UPDATE=1` | Allow the update flow in development builds |

### Terminal plugin configuration

| Field | Description |
|---|---|
| `publicOrigin` | Address clients use to reach the terminal |
| `deviceStore` | Path to the device registry (stores only token hashes) |
| `updatesDir` | Directory containing the update manifest and packages |
| `allowLegacySecret` | Whether to accept the legacy shared-secret channel; disable it after all clients have upgraded |
| `sharedSecret` | Admin shared secret, **required** by the plugin (never commit it; see `plugins/brain-native-shell/README.md`) |
| `tunnelSshTarget` / `tunnelSshPort` | Optional: SSH target and port for authorizing client tunnel public keys on this terminal at pairing (can also be set online via `brain_devices action=tunnel-ssh-target`) |
| `sshUser` | Optional: default SSH username the client uses when deriving `user@host` |

## Notes

1. **The client is not a server backend.** Without the companion `brain-native-shell` plugin, pairing, updates, and desktop control are unavailable. Neither the packages nor the repo contain any tunnel private key — keys are generated locally on each device.
2. **Platform scope.** Distribution packages currently target Windows 10 / 11 x64 only; `scripts/test-linux-e2e.sh` is for regression testing only.
3. **Use HTTPS over the public internet.** `publicOrigin` should be the HTTPS address behind a reverse proxy. Do not expose the terminal's plain HTTP port directly to the public internet.
4. **Your terminal is your update source.** The client trusts `latest.json` and packages served by the terminal you configured. If the terminal is compromised, so is the update channel. Protect the terminal and make sure `updatesDir` cannot be written by others.
5. **Never commit real credentials.** `device.json`, `shared-secret.txt`, links containing `?token=`, and legacy `brain-config.json` files containing secrets are all sensitive. This repo's default config is an empty `{}`.
6. **Install location.** Auto-update replaces `resources/app`, so install into a directory writable by the current user (the default location is fine) — not `C:\Program Files`.
7. **Desktop control prerequisites.** Windows must be signed in and unlocked. The helper starts only when the terminal dispatches tasks and exits after about 60 seconds idle; it takes over your mouse and keyboard while running, so make sure you know it is happening.
8. **Privacy boundary.** The client collects no telemetry; crash dumps stay on disk; logs are redacted. Session content and tool calls are handled by your own DSH terminal — privacy ultimately depends on your terminal's configuration and the model providers you use.
9. **Multiple instances.** Single-instance by default; don't install repeatedly into different directories on the same machine.
10. **Names and internal identifiers.** The public name is DS Harness Cloud, and the server side is called the DSH terminal. The internal user data directory `dsh-brain-native`, config `brain-config.json`, and install directory `DS Harness Cloud` are historical names kept to avoid breaking existing installations and auto-update.
11. **Not an official project.** This is not a client released by DeepSeek. The UI and preload come from DSH itself; check the upstream project's terms of use and redistribution before distributing externally.
12. **License.** Parts of the client shell modules are adapted from [anywhere-labs/dsh-desktop](https://github.com/anywhere-labs/dsh-desktop) (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). This project itself is released under MIT — see [LICENSE](LICENSE).

## FAQ

**Q: Where do I get a pairing code?**
In a DSH session on the terminal, ask the model to call `brain_devices` with `action: "code"`. If there is no signed-in session on the terminal yet, open DSH Web using the `?token=` login link from the terminal's startup log and start a session.

**Q: Clicking "Login" ends at 127.0.0.1/oauth/callback with a 404?**
Upgrade to v1.1.5 or newer. The client's loopback proxy now preserves the original `Host` for that callback so DSH can recognize the login callback.

**Q: Why don't I need to pair again after changing addresses or networks?**
The device token belongs to this client, not to one address. When you change address or route, the client exchanges a cookie at the new address using the same token. LAN and public cookies are cached separately.

**Q: When does LAN/public switching take effect?**
Every time the page loads (including refresh), when the client starts, or when you click "Reconnect now" in Settings, it re-probes LAN reachability and picks the appropriate route.

**Q: Desktop control isn't responding?**
Check that the client is online, Windows is not locked, and no firewall is blocking outbound connections; then check device status from the terminal side. The helper only starts when tasks arrive — that is by design.

**Q: GPU artifacts or startup glitches?**
Settings → System → turn off Chrome hardware acceleration, then restart the client; or temporarily set the environment variable `DSH_CLOUD_SOFTWARE_GL=1`.

**Q: What if an update fails?**
First check that the install directory is writable. If a new version fails to start, it rolls back to the previous version automatically; the Settings window shows the most recent rollback.

## Development & testing

```bash
# Pure-logic unit tests (Node.js, no Electron needed)
node --test scripts/test-prefs.mjs scripts/test-shell-modules.mjs scripts/test-tunnel.mjs

# Terminal plugin unit tests (pairing codes, notification queue)
node --test plugins/brain-native-shell/devices.test.mjs plugins/brain-native-shell/notifications.test.mjs

# Sync official frontend static files of the same version as the terminal
node scripts/sync-frontend.mjs

# Build the lightweight package (~1 MB) and latest.json
node scripts/build-lightweight.mjs
```

### Key files

| File | Purpose |
|---|---|
| `main.js` | Main process: protocol forwarding, local proxy, windows/tray/menus, desktop control long polling, download manager |
| `downloads.html` / `preload-downloads.cjs` | Dedicated download manager window (isolated preload exposing only download-control IPC) |
| `preload-app.cjs` | Official desktop preload (only local path bridge disabled by default so remote files upload as bytes) |
| `frontend-dist/` | Official frontend static files synced with the terminal |
| `bootstrap.js` | Bootstrap: automatic rollback if main script fails to load |
| `updater.js` / `update-safety.js` | Auto-update state machine, verification, atomic swap, and rollback |
| `prefs.js` | Default values and normalization for client preferences |
| `pairing.js` | Local read/write of the device token |
| `tunnel.js` | Built-in reverse SSH tunnel daemon (optional; uses local `%APPDATA%\dsh-brain-native\tunnel\id_ed25519_dsh_client`) |
| `security-guards.js` | Permission and navigation guards |
| `log-safety.js` | Log redaction, rate limiting, and rotation |
| `renderer-recovery.js` | Renderer crash / blank-screen recovery |
| `browser-guests.js` | Sidebar browser leases and isolation |
| `pc-helper.ps1` | Windows desktop helper |
| `scripts/` | Frontend sync, packaging, installer, and test scripts |
| `docs/` | Documentation |

## Contributing

Issues and PRs are welcome. Before submitting, please:

1. Run the unit tests above and describe how you verified the change;
2. Check `git diff` for internal IPs, domains, tokens, cookies, or machine identifiers;
3. Never commit local logs, `device.json`, `shared-secret.txt`, links with `?token=`, or screenshots containing account information.

## About us

- GitHub: https://github.com/muchkillhao-ops/DS-Harness-Cloud
- Bilibili: https://space.bilibili.com/97032

## Acknowledgements & license

- [anywhere-labs/dsh-desktop](https://github.com/anywhere-labs/dsh-desktop): some client shell modules were referenced or adapted from this project, MIT licensed; full notice in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- DSH (DeepSeek Harness) and its frontend assets belong to their original authors; this project only provides the client shell.
- This project is released under the MIT License — see [LICENSE](LICENSE).
