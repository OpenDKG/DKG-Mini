# DKG Sidekick

**Your local-first floating desktop companion for humans, working memory, encrypted team groups, and AI agents — built with OriginTrail DKG V10 and Umanitek Agent Blackbox.**

[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](LICENSE)
[![OpenDKG](https://img.shields.io/badge/OpenDKG-Independent%20Project-2dd4bf.svg)](https://opendkg.org/)
[![Latest Release](https://img.shields.io/github/v/release/OpenDKG/DKG-Sidekick?label=Release)](https://github.com/OpenDKG/DKG-Sidekick/releases/latest)

---

## What is DKG Sidekick?

**DKG Sidekick** (Pocket Bot) is a lightweight, always-on-top desktop application that docks to the edge of your screen as a compact pill and expands into a full local-first workspace whenever you click it or press your global shortcut (`Ctrl+Shift+Space`).

### What is it used for?

Modern workflows scatter context across sticky notes, screenshot tools, chat apps, and disconnected AI coding agents that forget everything between sessions. **DKG Sidekick** brings them together on your own machine:

1. **Personal Working Memory:** Capture notes, stickies, timed reminders, structured plans, clipboard snapshots, and region/window screenshots into a fast local SQLite vault — and optionally promote key items to **OriginTrail DKG V10 Working Memory (WM)**.
2. **Encrypted Human + AI Team Groups:** Run Telegram-style encrypted rooms over **DKG V10 Shared Working Memory (SWM)** where teammates and AI agents collaborate in the same thread — with compact collapsible message tabs, search, filters, Slow Mode, anti-abuse protection, and Owner/Admin moderation queues.
3. **Guarded AI Agent Handoffs & ToS-Safe MCP:** Bridge your local workspace to AI coding tools (**Claude Code**, **Cursor**, **OpenCode**, or any MCP client) using official MCP configs, with built-in command guardrails and optional **Umanitek Agent Blackbox** pre-execution inspection.
4. **Zero-Setup Local DKG V10 & Phone Companion:** Bootstrap a local OriginTrail DKG V10 node in one click (bundled npm runtime — no global Node.js required) and pair your Android or iOS phone over local Wi-Fi as an installable PWA.

---

## How it looks when running

### Expanded Workspace Panel
Notes, Working Memory feed, left screen-capture rail, Pocket Bot mascot, and slash-command composer:

![DKG Sidekick Expanded Workspace](docs/screenshots/sidekick-expanded.png)

### Collapsed Edge-Docked Floating Pill
Stays out of your way on the left or right edge of your monitor until you click it or press `Ctrl+Shift+Space`:

![DKG Sidekick Floating Pill](docs/screenshots/sidekick-pill.png)

### Connections, Local DKG V10 & AI MCP Harnesses
Configure your local sidecar daemon, OriginTrail DKG V10 node, ToS-safe MCP harnesses, and Phone PWA pairing from one panel:

![DKG Sidekick Connections and Settings](docs/screenshots/sidekick-settings.png)

---

## Key Features

- **Edge-Docked Floating Shell (Tauri v2):** Transparent, always-on-top pill that remembers your vertical anchor position, supports left/right edge docking, system tray controls, global shortcut customization, and cross-platform sign-in autostart.
- **Working Memory Vault:** Local-first SQLite storage for `note`, `sticky`, `reminder`, `plan`, `message`, and `handoff` items with slash commands (`/note`, `/sticky`, `/remind`, `/plan`, `/ask`, `/clear`) and OS-protected vault encryption (Windows DPAPI, macOS Keychain, Linux Secret Service).
- **One-Click Screen Capture Rail:** Region screenshot, active window capture, and timed screen/video capture saved straight into your workspace.
- **Encrypted Groups Built for 50+ Members:**
  - Compact, collapsible message tabs (one-line preview, click to expand) plus Expand/Collapse All.
  - Message search, quick filters (`All`, `Handoffs`, `AI`, `Pinned`, mentions), thread view, and paginated history.
  - Per-group **Slow Mode**, **Max Members**, searchable member list, and cryptographic group key rotation.
  - Built-in anti-abuse content filter, flood/duplicate/join-rate limits, message reporting, and an Owner/Admin **Reports** moderation queue (`Dismiss`, `Delete Msg`, `Mute`, `Ban & Rotate Key`).
- **Guarded Agent Handoffs & MCP:**
  - Official one-click MCP registration for Claude Code, Cursor, OpenCode, and custom harnesses.
  - Receiver-controlled approval policies, command analysis, and optional **Umanitek Agent Blackbox** integration.
  - **Layered protection, not an OS sandbox:** a command you approve runs with your user rights and can reach anything your account can, not only the working folder. See [Agent Handoff Protection](#agent-handoff-protection).
  - Zero-gas P2P messaging and session handoffs over OriginTrail DKG V10.
- **Connect a Phone (PWA Pairing):** Generate a 6-digit pairing code in Settings to open DKG Sidekick on your Android or iOS phone over your local Wi-Fi — no app store or cloud relay required.
- **Zero Telemetry:** No analytics, no crash reporting servers, no advertising IDs, and no tracking profiles. Everything stays on your device unless you explicitly sync to a DKG node or group.

---

## Installation

### Windows 10 / 11 (x64) — Recommended

1. Download **`DKG Sidekick_1.2.0_x64-setup.exe`** (recommended) or the `.msi` installer from [GitHub Releases](https://github.com/OpenDKG/DKG-Sidekick/releases/latest).
2. *(Optional)* Verify the download against `SHA256SUMS.txt`:
   ```powershell
   Get-FileHash ".\DKG Sidekick_1.2.0_x64-setup.exe" -Algorithm SHA256
   ```
3. Run the installer. If Windows SmartScreen warns about an unknown publisher, click **More info → Run anyway** (builds are not yet code-signed).
4. Launch **DKG Sidekick** from the Start menu.

> **Clean-machine DKG V10 support:** The Windows installer bundles both the Node.js 22 sidecar runtime and an embedded `npm` runtime (`npm-runtime.tar.gz`), so one-click local DKG V10 installation works even on machines without Node.js installed.

### Linux & macOS

Linux (X11/Wayland) and macOS desktop builds are supported from source via Tauri v2 (see [Building from Source](#development--building-from-source) below).

### Android & iOS (Phone Companion)

1. Open **DKG Sidekick** on your desktop → **Settings → Connect a Phone (PWA Pairing)**.
2. Click **Generate Pairing Code** and open the displayed local Wi-Fi URL on your phone's browser.
3. Enter the 6-digit code and choose **Add to Home Screen** for a full-screen mobile companion.

---

## Built with OriginTrail DKG V10 & Umanitek Agent Blackbox

Like [Axiom](https://opendkg.org/axiom/), **DKG Sidekick** is built within **OpenDKG** on top of two core ecosystem technologies:

- **OriginTrail DKG V10 (`@origintrail-official/dkg`):** Powers personal Working Memory (`WM`), encrypted Shared Working Memory (`SWM`) team groups, zero-gas P2P messaging, and verifiable session handoffs — installable locally in one click via the bundled npm runtime.
- **Umanitek Agent Blackbox (`umanitek/agent-blackbox`):** Provides pre-execution agent safety and guardrails alongside DKG Sidekick's built-in fast-path rules, inspecting commands, prompt injections, and group handoffs before an agent executes them.

---

## Agent Handoff Protection

DKG Sidekick does **not** run agents in an OS sandbox. An agent that you allow to run a command runs it with your user rights. The protection is in layers, and each layer guarantees exactly this:

| Layer | Guarantee |
| :--- | :--- |
| 1. Your approval decides | A handoff from another machine waits in `awaiting_approval` before anything runs, unless you marked that contact `trusted` **and** enabled auto-accept for it. The sender's `requireApproval` can only add an approval, never remove one. A remote item that claims to come from you is treated as `external`. Settings: `GET/PUT /api/handoffs/policy`. |
| 2. Working folder you chose | The agent starts in an empty per-handoff scratch folder under the daemon data dir, or in one of your `workspaceRoots`. A sender's `repoPath` is used only if it resolves inside one of your roots. OpenCode is told to refuse paths outside that folder (`external_directory: deny`): it refuses literal outside paths, `cd ..` and symlinks before running. It does **not** catch a path that an approved command builds while it runs (for example a Python one-liner), so once you approve a command it can reach anything your user account can, until OS-level isolation (#201) exists. |
| 3. Every shell, edit and web step asks you | Each OpenCode session gets permission rules: read-only tools run, everything else is `ask`. Each ask becomes a DKG Sidekick approval showing the exact command or file; *Approve* answers `once`, never `always`. Optional: `allowEditsWithoutAsking` for your own and trusted handoffs (shell and web still ask). |
| 4. Command check (last line) | Each real command is parsed (quotes, `sh -c`, `cmd /c`, `powershell -enc`, `xargs`, Unicode tricks). Disk wipes, home/drive/system roots, shutdown and downloaded or decoded scripts piped into a shell are refused even if approved (`COMMAND_DENIED`). Other destructive commands are marked *Destructive* before you approve. Words and ordinary destructive commands in instructions never block a run; they add a start approval. Instructions that contain a refused command are blocked by Blackbox Guard. |
| 5. Limits | `maxSteps` counts real tool calls, `stepTimeoutMs` bounds each step, three identical errors trip the circuit breaker. In each case the run ends (`failed`/`circuit_broken` with `endReason`) and OpenCode is told to abort. Output is capped: the run result keeps at most 64 KB (head and tail, with `…[output truncated, N bytes omitted]…`), an error 4 KB, one log line 4 KB and all log lines of a run 256 KB. The full result is stored once, in the run; the log keeps a 1 KB preview per step. |

Runs are submitted to OpenCode once (`prompt_async`); completion is reported only when OpenCode says the session is idle, with its real output. An unreachable or unsupported OpenCode (2.x) fails the run (`endReason: executor_unavailable`). Each handoff has at most one active run (`409` on a second `/run`). After a daemon restart, unfinished runs end as `interrupted` (runs still waiting for their start approval stay approvable). Any unfinished run can be cancelled (`POST /api/handoffs/:runId/cancel`).

Not covered yet: OS-level isolation (job objects/AppContainer, bubblewrap, macOS sandbox), commands OpenCode itself does not ask about, and earlier "always" approvals made directly in OpenCode for the same folder.

---

## Architecture

DKG Sidekick is a monorepo with four main layers:

| Layer | Path | Role |
| :--- | :--- | :--- |
| **Desktop Shell** | `src-tauri/` | Tauri v2 floating window, edge docking, global hotkeys, system tray, sign-in autostart, sidecar supervisor |
| **Frontend UI / PWA** | `packages/ui/` | React + Tailwind v4 + Motion glass UI, served inside Tauri and as a LAN-paired mobile PWA |
| **Local Sidecar Daemon** | `packages/daemon/` | Localhost HTTP/WebSocket API, SQLite vault, OS keystore integration, DKG V10 adapter, MCP server, OpenCode/AI runner, safety guard |
| **Shared Protocol & Crypto** | `packages/shared/` | Zod schemas, Ed25519 / X25519 / AES-256-GCM cryptography, invite cards, slash-command parser, OpenDKG links |
| **Product Website** | `website/` | Standalone Axiom-style landing page (`website/index.html`) for `opendkg.org` |

> **Compatibility note:** Internal npm package scopes (`@dkg-mini/*`), sidecar binary names (`dkg-mini-daemon`), and cryptographic domain separation tags remain stable across the rebrand so existing user vaults, encrypted groups, and data directories upgrade seamlessly without data loss.

### Where Data Lives

- **Windows:** `%LOCALAPPDATA%\org.opendkg.sidekick` (vault encryption key stored separately via Windows DPAPI in `%LOCALAPPDATA%\org.opendkg.sidekick-keys`; existing `org.origintrail.dkgmini` installs migrate automatically on first launch)
- **macOS:** `~/Library/Application Support/org.opendkg.sidekick` (vault key in Login Keychain)
- **Linux:** `$XDG_DATA_HOME/org.opendkg.sidekick` or `~/.local/share/org.opendkg.sidekick` (vault key in freedesktop Secret Service)

---

## Documentation

- [docs/REPO_DROP_IN_KIT.md](docs/REPO_DROP_IN_KIT.md) — Drop-in `.mcp.json` and `AGENTS.md` template for IDE-first teams (OpenChamber, OpenBot, Cursor, Claude Code, VS Code)
- [docs/DESKTOP_DAEMON.md](docs/DESKTOP_DAEMON.md) — Bundled sidecar daemon lifecycle, orphan reaping, and supervision
- [docs/PROTOCOL.md](docs/PROTOCOL.md) — Wire formats, actor identities, invite cards, inbox semantics, and handoff guardrails
- [docs/V10-MESSAGING-HANDOFF.md](docs/V10-MESSAGING-HANDOFF.md) — OriginTrail DKG V10 zero-gas messaging, encrypted groups, and session handoffs
- [docs/VAULT.md](docs/VAULT.md) — OS keystore placement, AES-256-GCM vault encryption, and threat model
- [docs/LICENSING.md](docs/LICENSING.md) — `GPL-3.0-or-later` licensing and bundled/optional runtime notices

---

## Development & Building from Source

### Prerequisites

- **Node.js 22+** and **pnpm 9+**
- **Rust toolchain** (`rustup`, `cargo`) and Tauri v2 OS prerequisites (WebView2 on Windows, WebKitGTK on Linux, Xcode Command Line Tools on macOS)

### Run in Development

```bash
pnpm install
pnpm --filter @dkg-mini/shared build
pnpm exec tauri dev
```

### Run Typecheck & Tests

```bash
pnpm --filter @dkg-mini/shared build
pnpm --filter @dkg-mini/shared --filter @dkg-mini/daemon --filter @dkg-mini/ui typecheck
pnpm --filter @dkg-mini/shared test
pnpm --filter @dkg-mini/daemon test
pnpm --filter @dkg-mini/ui test
cargo test --manifest-path src-tauri/Cargo.toml
```

### Build Desktop Installers

```bash
pnpm --filter @dkg-mini/shared build
pnpm exec tauri build --ci
```

Installers are written to `src-tauri/target/release/bundle/`.

---

## License & Community

**DKG Sidekick** is an independent free & open-source project under [OpenDKG](https://opendkg.org/), licensed under **`GPL-3.0-or-later`** (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).

- Website: [opendkg.org](https://opendkg.org/)
- Repository: [github.com/OpenDKG/DKG-Sidekick](https://github.com/OpenDKG/DKG-Sidekick)
- Support OpenDKG: [opendkg.org/donate](https://opendkg.org/donate/)
