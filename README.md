# DKG Mini — Cozy Sidecar AI Companion & OriginTrail DKG V10 Workspace (`v0.2.0`)

[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](#license--opendkg)
[![Tauri v2](https://img.shields.io/badge/Desktop-Tauri%20v2%20(Windows--First)-24C8DB?style=flat-square&logo=tauri)](https://v2.tauri.app/)
[![React 19](https://img.shields.io/badge/UI-React%2019%20%2B%20Motion-61DAFB?style=flat-square&logo=react)](https://react.dev/)
[![Node.js 22+](https://img.shields.io/badge/Daemon-Node.js%2022%2B%20SQLite-339933?style=flat-square&logo=node.js)](https://nodejs.org/)
[![OriginTrail DKG V10](https://img.shields.io/badge/Knowledge-OriginTrail%20DKG%20V10%20(WM%2FSWM%2FVM)-8B5CF6?style=flat-square)](https://origintrail.io/)
[![Encryption](https://img.shields.io/badge/SWM%20Privacy-AES--256--GCM-10B981?style=flat-square)](#dkg-v10-memory-tiers--privacy-model)

**DKG Mini** is a Windows-first, edge-docked AI companion and collaborative workspace built with **Tauri v2** (with OS abstraction for Phase 2 Linux/macOS readiness) and an installable **Mobile/Web PWA**. It pairs instant local **SQLite** persistence (`< 10 ms`) with **OriginTrail DKG V10** (`WM` Working Memory, `SWM` Shared Working Memory, and `VM` Verifiable Memory) so humans and AI coding agents can collaborate using encrypted notes, stickies, reminders, plans, messages, staged files, and approval-gated agent handoffs with zero gas fees on day-to-day work.

---

## What's New in `v0.2.0`

- **Windows-First Desktop Ergonomics (`src-tauri` + `EdgePill`):**
  - **Hover-to-Expand:** Hovering the collapsed `76×128` edge pill (`150 ms` hover-intent) smoothly expands the `450×660` sidecar, collapsing back after `420 ms` leave-intent unless pinned, typing, voice-active, dragging, or viewing a menu/modal.
  - **Free Drag & Work-Area Clamping:** Native OS drag (`start_window_drag`) with persistent `custom_pos` clamped safely inside the active monitor's work area across mode transitions.
  - **Micro-Dot (`44×44`) & System Tray:** Shrink PocketBot to an unobtrusive floating micro-dot with a live SVG progress ring when agent handoffs are running, or hide completely to the system tray (`Alt+Space` / `Ctrl+Shift+Space` restores anytime).
  - **OS Abstraction Layer (`src-tauri/src/platform/`):** Windows Explorer launcher (`CREATE_NO_WINDOW`) for `/captures` and Tray *Open Captures Folder*, with macOS (`open`) / Linux (`xdg-open`) fallbacks ready for Phase 2.
- **Drag-to-Button + Drop Shelf (`DropShelf`) + EXIF / WebP:** Dragging files over the PocketBot pill immediately expands into the multi-file **Drop Shelf** (1–5 files, up to 25 MB), offering 1-click **Strip EXIF** (Canvas re-encode), **PNG ↔ WebP** conversion, SHA-256 content-addressed daemon staging (`/api/staging/upload`), and automatic UTF-8 text extraction for `.txt` / `.md` / `.json` / `.csv`.
- **Smart Clipboard + 20-Item Secret-Filtered History (`ClipboardChip`):** Reads clipboard text via `tauri-plugin-clipboard-manager` (or browser Clipboard API), automatically filters private keys, JWTs, API tokens, and password assignments via `isSensitiveClipboardText`, maintains a deduplicated 20-item ring buffer (`/api/clipboard/history`), and surfaces 1-click Zero-Paste actions (*Summarize*, *Translate*, *Sticky*, *Send*).
- **Voice Mode & Instant `<1 ms` Micro-Tools (`MagicInput`):**
  - **Voice Mode:** Web Speech API push-to-talk / toggle with live animated waveform bars, `listening` PocketBot mood, and optional TTS readout (`speechSynthesis`).
  - **Instant Micro-Tools (`evaluateMicroTool`):** Zero-latency offline evaluation for math (`sqrt`, `pi`, arithmetic), currency & unit conversions (`250 EUR in RSD`, `72 F in C`, `10 km to mi`), world timezones (`time in Tokyo`), and slash commands (`/captures`, `/clear`, `/hide`, `/mini`, `/focus`).
- **Peek Notifications (`PeekToast`):** Unobtrusive slide-out notifications triggered by `peek_notification` WebSocket events (handoff status, incoming mail/handoffs, reminder alerts) with 1-click focus.
- **Layered handoff protection, not an OS sandbox (`packages/daemon/src/ai/runner.ts`, `sandbox.ts`):** you approve remote handoffs, the agent works in a folder you chose, every shell/edit/web step of OpenCode asks you, a parsed command check refuses disk wipes and piped downloads, and step limits, timeouts and a circuit breaker stop the agent. A command you approve still runs with your user rights and can reach anything your account can, not only that folder. See [Agent handoff protection](#agent-handoff-protection-what-is-and-is-not-guaranteed).
- **Dark-Only 2027 Frame-Reactive UI, Icon Shapes & Custom Accents:** Locked to deep **Glass Dark 2027** (`rgba(10, 12, 22, 0.94)`), morphing the outer glowing frame, specular border, top shimmer bar, PocketBot visor/antenna, and focus ring per mode; includes **4 Icon Shapes** (`squircle`, `orb`, `hex`, `pebble`), **Focus / DND Mode** (PocketBot wears glowing headphones), **Custom Accent Overrides**, right-click **Context Menu**, and **Clear History** (`DELETE /api/history/:target`).
- **GPL-3.0-or-later License & OpenDKG Support:** Licensed under **GPL-3.0-or-later** with direct OpenDKG links and donation info in Settings.

---

## Architecture

```text
+-----------------------------------------------------------------------------+
| FRONTEND CLIENTS (packages/ui — React 19 + TS + Tailwind + Motion + PWA)    |
|  +-- Desktop Sidecar (src-tauri / Tauri v2): Micro 44x44 / Pill 76x128 <->  |
|  |   Expanded 450x660 (Free Drag, Hover-to-Expand, DropShelf, PeekToast)    |
|  +-- Mobile / Web PWA: HTTPS via Tailscale Serve or Cloudflare Tunnel       |
+--------------------------------------+--------------------------------------+
                                       | HTTP + WebSocket (127.0.0.1:43110)
                                       v
+-----------------------------------------------------------------------------+
| SIDECAR DAEMON (packages/daemon — Node.js / TypeScript Orchestrator)        |
|  +-- 1. Fast Store (node:sqlite WAL): items, staging, clipboard, sync_queue |
|  +-- 2. Identity & Inbox: @human, @owner/agent, dkgmini://actor/... cards   |
|  +-- 3. Ban-Safe AI Parser & Approval-Gated Runner (OpenCode/Ollama)        |
|  +-- 4. Reminder Scheduler (15s tick -> alert mood + peek + notification)   |
|  +-- 5. OriginTrail DKG V10 Bridge (http://127.0.0.1:9200)                  |
|         +-- WM  (Working Memory): local RDF quad knowledge assets (loopback) |
|         +-- SWM (Shared Working Memory): AES-256-GCM P2P team sync (0 gas)  |
|         +-- VM  (Verifiable Memory): explicit async on-chain UAL anchoring  |
+-----------------------------------------------------------------------------+
```

---

## Glass Dark 2027 Frame-Reactive 6-Mode Showcase

DKG Mini locks its interior to high-contrast **Glass Dark 2027** (`Manrope` + `JetBrains Mono`, `backdrop-blur-2xl`) while smoothly morphing the outer glowing window frame, specular accent border, active icon halo, and PocketBot antenna/visor across 6 modes (customizable with per-mode or global accent overrides and 4 icon shapes: `squircle`, `orb`, `hex`, `pebble`):

| Mode | Label | Eyebrow | Default Accent | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `note` | **Notes** | `WORKING MEMORY` | Mint / Emerald (`#34d399` / `#10b981`) | Structured thoughts, GraphRAG notes, staged attachments, and optional VM anchoring |
| `sticky` | **Stickies** | `PINBOARD` | Sunny Mango / Amber (`#facc15` / `#fb923c`) | Playful tilted pinboard cards (`sun`, `peach`, `mint`, `sky`, `rose`, `lavender`) |
| `reminder` | **Reminders** | `TEMPORAL TRIGGER` | Warm Peach / Gold (`#fbbf24` / `#f97316`) | Quick time chips, due triggers, and desktop/PWA chime alerts |
| `plan` | **Plans** | `EXECUTION GRAPH` | Sky Cyan / Azure (`#38bdf8` / `#06b6d4`) | Interactive checklists with animated SVG progress tracking |
| `message` | **Mail & Chat** | `SWM CORRESPONDENCE` | Rose Pink / Berry (`#f472b6` / `#ec4899`) | Encrypted team correspondence between humans and AI agents |
| `handoff` | **Agent Handoff** | `AUTONOMOUS DELEGATION` | Electric Lavender (`#a78bfa` / `#8b5cf6`) | Approval-gated task delegation with live logs and HITL Approve/Reject/Cancel |

---

## PocketBot States

The custom animated SVG mascot (**PocketBot**) lives in the micro-dot, edge pill, and expanded panel header, reflecting live daemon and UI state via `BotMood`:

| Mood | Trigger & Behavior |
| :--- | :--- |
| `idle` | Gentle vertical float, periodic eye blink, soft antenna pulse (displays glowing headphones when Focus/DND is active) |
| `peeking` | Hovering the edge pill tilts PocketBot outward from the screen edge |
| `listening` | Typing in Magic Input or capturing Voice Mode shifts eye pupils and lights the antenna |
| `thinking` | AI Intent Parser or Agent Runner is processing (animated visor waves + aura) |
| `sending` | Dispatching an item or SWM packet (energy launch animation) |
| `happy` | Task saved, handoff accepted, or run completed (happy arc eyes + sparkles) |
| `alert` | 15s reminder trigger or incoming inbox delivery (amber glow + chime + `PeekToast`) |
| `error` | Refused command, timeout, circuit-breaker trip, or daemon/DKG error (head shake + `@ _ @` visor) |

---

## Human & Agent ID / Inbox Sharing Workflow

Every participant—human or AI agent—has a typed identity (`ActorIdentity`), a readable handle, and a unique actor ID (`dkgm_u_...` for humans, `dkgm_a_...` for agents):

1. **Configure your identity**: Set your own human handle (e.g., `@owner` or `@marko`) and register local agents (e.g., `@owner/opencode`, `@owner/antigravity`, `@owner/claude-code`, `@agent:reviewer`).
2. **Share Invite Cards**: Generate a compact URI (`dkgmini://actor/<base64url>`) encoding `actorId`, `kind`, `handle`, `displayName`, `agentRuntime`, `dkgPeerId`, and `capabilities`.
3. **Import contacts**: Paste a teammate's or remote agent's `dkgmini://actor/...` card into the Identity & Contacts drawer (`POST /api/contacts/import-card`) and set their trust level (`trusted`, `known`, or `external`).
4. **Poll or receive inboxes**: Any human or autonomous agent daemon can fetch work addressed to it via `GET /api/inbox/:handleOrId` and acknowledge progress via `POST /api/inbox/:itemId/ack` (`accepted` -> `running` -> `done` / `failed`).

See [docs/PROTOCOL.md](docs/PROTOCOL.md) for full schemas, handle validation regexes, handoff guardrails, and IPC/wire contracts.

---

## DKG V10 Memory Tiers & Privacy Model

| Layer | Role | Cost / Persistence | How DKG Mini Uses It |
| :--- | :--- | :--- | :--- |
| **SQLite (WAL)** | Instant local store | `0 gas`, permanent on disk | Primary <10ms store for items, attachments, 20-item clipboard history, reminders, handoff logs, and `sync_queue` |
| **DKG `WM`** | Working Memory | `0 TRAC`, local Oxigraph RDF quads | Stores non-private knowledge assets on a loopback node via `POST /api/knowledge-assets` |
| **DKG `SWM`** | Shared Working Memory | `0 TRAC`, TTL-bounded P2P GossipSub | Syncs encrypted team messages/plans/handoffs in a curated Context Graph (`alsoShareSwm: true`) |
| **DKG `VM`** | Verifiable Memory | On-chain UAL publish (explicit) | Optional async promotion via `POST /api/items/:id/anchor-vm`; `dkgUal` is saved only after the node job finalizes |

### SWM Confidentiality (`v2` Envelope: `AES-256-GCM` + `Ed25519` + `scrypt`)

OriginTrail DKG V10 `SWM` cryptographically signs gossip envelopes (`GossipEnvelope`), but payloads are not encrypted by default. **DKG Mini wraps all SWM traffic in signed `SwmWirePacket` (`v: 2`) envelopes before leaving the daemon**:

- **Zero-setup random keys & key rotation:** When `TEAM_SWM_PASSPHRASE` is unset, each install generates a random 256-bit team key (never a hard-coded default), shared via `dkgmini-team:v2:` invites and rotated via X25519-sealed `SwmKeyGrant` packets (`POST /api/dkg/team/rotate-key`). When a passphrase is set, keys are derived via **`scrypt`** with a per-team random 16-byte `kdfSalt`.
- **Authenticated encryption + sender signatures:** Payloads are encrypted with **AES-256-GCM** using envelope header AAD and signed with **Ed25519** (`sigAlg: 'ed25519'`) plus per-sender sliding replay windows; signature verification runs before KDF or decryption.
- **Minimal cleartext header:** Only `{ v, packetId, kid, kdfSalt?, senderId, senderPublicKey, timestamp, seq, nonce, ct, sigAlg, sig }` stays in the wire header — `mode`, `subGraph`, handles, and `recipientIds` stay encrypted inside `ct`.
- **Fail-closed `v1` rejection & TTL durability:** Legacy `v: 1` packets fail closed with security audit events, and decrypted `v: 2` items persist immediately into local SQLite before SWM TTL expires.

### Saved secrets and the vault key

Your AI API key, Wiki token, team passphrase and identity keys are stored encrypted (AES-256-GCM) in the data folder. The key that unlocks them is **not** in the data folder. It is in your operating system's key store:

| System | Where the key is |
| :--- | :--- |
| Windows | Protected with DPAPI for your Windows account (`%LOCALAPPDATA%\org.origintrail.dkgmini-keys`) |
| macOS | Your login Keychain (service `dkg-mini`) |
| Linux desktop | Your keyring (GNOME Keyring, KWallet or KeePassXC via Secret Service) |
| No key store (e.g. a headless server) | A file only your user can read, in `~/.local/state/dkg-mini/keys`, outside the data folder |

On Windows the key folder sits outside both the `%LOCALAPPDATA%\DKG Mini` install folder and the `%LOCALAPPDATA%\org.origintrail.dkgmini` data folder, so installing, upgrading or uninstalling the app does not remove your keys.

What this protects against, in plain words:
- Someone who gets a **copy of the data folder** (a backup, a synced folder, a copied disk, another user account that can read it) **cannot read your secrets**. They also need your logged-in account or your keyring.
- A program that runs **as you, while you are logged in** can still ask the key store for the key, just like DKG Mini does. No app-level vault can stop that. Keep untrusted software off your account.
- On the headless fallback, anyone who can read both the data folder and the key folder as your user can decrypt the secrets. `GET /api/health` shows `vaultKey.backend: "file"` and the daemon log says so at start.

The first start after an update moves an old `local-vault.key` out of the data folder into the key store. It checks that the moved key works before it deletes the old file, so an interrupted start loses nothing. If the key store that holds the key cannot be reached (for example a copied data folder on another machine), the vault reports `locked` and refuses to overwrite anything. Details: [docs/VAULT.md](docs/VAULT.md).

---

## Ban-Safe AI & Agent Handoff Protection

- **Official & Local Providers Only**: Supports `opencode serve` (`OPENCODE_URL`), official API-key providers (`AI_PROVIDER_API_KEY` for OpenRouter / Anthropic / Gemini), local `Ollama` (`OLLAMA_HOST`), plus a fast deterministic heuristic fallback validated with **Zod**. Consumer subscription OAuth scraping is strictly prohibited. Handoffs are executed only by OpenCode (or answered in text by Ollama); a handoff is never re-sent to another provider.

### Agent handoff protection: what is and is not guaranteed

DKG Mini does **not** run agents in an OS sandbox. An agent that you allow to run a command runs it with your user rights. The protection is in layers, and each layer guarantees exactly this:

| Layer | Guarantee |
| :--- | :--- |
| 1. Your approval decides | A handoff from another machine waits in `awaiting_approval` before anything runs, unless you marked that contact `trusted` **and** enabled auto-accept for it. The sender's `requireApproval` can only add an approval, never remove one. A remote item that claims to come from you is treated as `external`. Settings: `GET/PUT /api/handoffs/policy`. |
| 2. Working folder you chose | The agent starts in an empty per-handoff scratch folder under the daemon data dir, or in one of your `workspaceRoots`. A sender's `repoPath` is used only if it resolves inside one of your roots. OpenCode is told to refuse paths outside that folder (`external_directory: deny`): it refuses literal outside paths, `cd ..` and symlinks before running. It does **not** catch a path that an approved command builds while it runs (for example a Python one-liner), so once you approve a command it can reach anything your user account can, until OS-level isolation (#201) exists. |
| 3. Every shell, edit and web step asks you | Each OpenCode session gets permission rules: read-only tools run, everything else is `ask`. Each ask becomes a DKG Mini approval showing the exact command or file; *Approve* answers `once`, never `always`. Optional: `allowEditsWithoutAsking` for your own and trusted handoffs (shell and web still ask). |
| 4. Command check (last line) | Each real command is parsed (quotes, `sh -c`, `cmd /c`, `powershell -enc`, `xargs`, Unicode tricks). Disk wipes, home/drive/system roots, shutdown and downloaded or decoded scripts piped into a shell are refused even if approved (`COMMAND_DENIED`). Other destructive commands are marked *Destructive* before you approve. Words and ordinary destructive commands in instructions never block a run; they add a start approval. Instructions that contain a refused command are blocked by Blackbox Guard. |
| 5. Limits | `maxSteps` counts real tool calls, `stepTimeoutMs` bounds each step, three identical errors trip the circuit breaker. In each case the run ends (`failed`/`circuit_broken` with `endReason`) and OpenCode is told to abort. Output is capped: the run result keeps at most 64 KB (head and tail, with `…[output truncated, N bytes omitted]…`), an error 4 KB, one log line 4 KB and all log lines of a run 256 KB. The full result is stored once, in the run; the log keeps a 1 KB preview per step. |

Runs are submitted to OpenCode once (`prompt_async`); completion is reported only when OpenCode says the session is idle, with its real output. An unreachable or unsupported OpenCode (2.x) fails the run (`endReason: executor_unavailable`). Each handoff has at most one active run (`409` on a second `/run`). After a daemon restart, unfinished runs end as `interrupted` (runs still waiting for their start approval stay approvable). Any unfinished run can be cancelled (`POST /api/handoffs/:runId/cancel`).

Not covered yet: OS-level isolation (job objects/AppContainer, bubblewrap, macOS sandbox), commands OpenCode itself does not ask about, and earlier "always" approvals made directly in OpenCode for the same folder.

---

## Where Data Lives

The desktop app and its daemon keep all user data in one per-user folder. Installers, upgrades and uninstallers leave it alone.

| OS | Folder |
|---|---|
| Windows | `%LOCALAPPDATA%\org.origintrail.dkgmini` |
| macOS | `~/Library/Application Support/org.origintrail.dkgmini` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/org.origintrail.dkgmini` |

It holds `dkg-mini.sqlite` (with WAL/SHM), `Captures/`, `staging/`, `logs/daemon.log`, `window-state.json` and `daemon.json` (pid and port of the running daemon). On first start the app moves an existing `~/.dkg-mini` (or `H:\DKG-Mini-Runtime\data` on Windows) into this folder once; where a move is not possible it copies and leaves the original in place. `DKG_MINI_DATA_DIR` overrides the folder for development. A daemon started on its own with `pnpm dev` still defaults to `~/.dkg-mini`.

---

## Quick Start

### Prerequisites

- **Node.js `>= 22.13`** (uses built-in `node:sqlite` `DatabaseSync`)
- **pnpm `>= 10`** (`packageManager: pnpm@11.21.0`)
- **Rust + Cargo** (for `src-tauri` desktop shell)
- Users of the desktop installers need none of the above: the installer brings its own daemon runtime.
- **Optional:** Local OriginTrail DKG V10 node at `http://127.0.0.1:9200`, `opencode serve` at `http://127.0.0.1:4096`, or Ollama at `http://127.0.0.1:11434`

### 1. Configure Environment

```powershell
Copy-Item .env.example .env
# Edit .env to set TEAM_SWM_PASSPHRASE, AI_PROVIDER, and optional DEVICE_BEARER_TOKEN
. H:\DKG-Mini-Runtime\env.ps1
pnpm install
```

### 2. Development Mode (Web / Daemon + UI)

```powershell
# Run daemon (127.0.0.1:43110) and Vite UI (localhost:5173) concurrently
pnpm dev

# Or run individually:
pnpm dev:daemon
pnpm dev:ui
```

### 3. Desktop Sidecar (Tauri v2)

The installers ship their own daemon: the official Node.js 22 runtime as the `dkg-mini-daemon` sidecar plus a one-file bundle of `packages/daemon`. The app starts it hidden on `127.0.0.1` (port 43110 if free, otherwise another free port, then it keeps that port), shows the pill once `GET /api/health` answers, restarts the daemon with backoff if it exits, and stops it on quit. Only one copy of the app runs at a time. Details: [`docs/DESKTOP_DAEMON.md`](docs/DESKTOP_DAEMON.md).

```powershell
# Stage the sidecar (downloads Node 22.23.5 once, checksum-pinned) and run the shell with it:
pnpm dev:tauri

# Use a daemon you started with `pnpm dev` instead of the bundled one:
$env:DKG_MINI_EXTERNAL_DAEMON_URL = "http://127.0.0.1:43110"; pnpm dev:tauri

# Check the Rust shell (stages the sidecar first, which tauri-build requires):
pnpm tauri:check

# Build native installers (.msi / .exe / .AppImage / .deb / .rpm / .dmg):
pnpm tauri:build
```

**Desktop Controls:**
- **Window Modes:** `micro` (`44×44` floating dot with live SVG progress ring), `pill` (`76×128` edge pill), `expanded` (`450×660` sidecar panel), and `hidden` (tray-only).
- **Hover & Drag:** Hover the pill to expand (`150 ms` intent); drag freely anywhere on screen (`custom_pos` clamped to monitor work area); drag files directly onto the pill to open `DropShelf`.
- **Global Shortcut:** `Alt+Space` (automatic fallback `Ctrl+Shift+Space`) shows/toggles Pocket Bot.
- **System Tray Menu:** *Show / Toggle Pocket Bot*, *Minimize to Micro-Dot*, *Hide to Tray*, *Dock Right*, *Dock Left*, *Open Captures Folder*, *Quit*.
- **Command Palette & Slash Micro-Tools:** `Ctrl+K` / `Cmd+K` searches items, contacts/agents, and modes; type `/captures`, `/clear`, `/hide`, `/mini`, or `/focus` in Magic Input for instant execution.

### 4. Mobile PWA over Tailscale or Cloudflare Tunnel

Because mobile devices do not run a background DKG V10 node, install `packages/ui` as a PWA on Android (Chrome) or iOS (Safari -> *Add to Home Screen*) and connect it securely to your home/VPS daemon:

1. Keep `DAEMON_HOST=127.0.0.1`. The daemon refuses to listen on any other address unless you set an explicit `DEVICE_BEARER_TOKEN` of at least 32 characters.
2. Run `pnpm build`; the daemon then also serves the built UI at `/`. Expose it over **Tailscale Serve** (`tailscale serve https / http://127.0.0.1:43110`) or **Cloudflare Tunnel** (`cloudflared tunnel --url http://127.0.0.1:43110`).
3. On the daemon host run `pnpm pair`. It prints a one-time pairing code that is valid for 5 minutes.
4. On the phone open the HTTPS URL, then **Settings**. Leave the Daemon URL empty when the UI comes from the same tunnel. Enter the pairing code in the token field and tap **Save**. The phone receives its own device token, and the daemon trusts the tunnel hostname from then on.
5. To list or revoke paired devices, run `pnpm pair --list` or `pnpm pair --revoke <deviceId>`. A quick tunnel whose hostname changes needs a new pairing. To allow a fixed hostname or a UI hosted elsewhere, set `DAEMON_ALLOWED_HOSTS` or `DAEMON_ALLOWED_ORIGINS`.

### 5. Build & Test

```powershell
pnpm build
pnpm test
pnpm typecheck
```

---

## REST & WebSocket API Reference (`127.0.0.1:43110`)

Every `/api/*` request, `/mcp` and `/ws` need `Authorization: Bearer <token>`. Only a minimal `GET /api/health` liveness probe and `POST /api/pairing/complete` are open. The token is one of:
- the per-install token: `DEVICE_BEARER_TOKEN` if set, otherwise `<data dir>/device-token`, which is created on first start with mode 0600 and also written to `<data dir>/connection.json`;
- a device token issued by pairing (a paired browser keeps it in its own `localStorage` so it stays paired; the install token is never put there, in argv or in logs). A device token can use the workspace but cannot change security-relevant settings (`PUT /api/settings`, `PATCH /api/wiki/settings`, `PATCH /api/updates/settings`) or manage pairing.

Browsers cannot send headers on a WebSocket. They call `POST /api/ws/ticket` with the bearer token and open `/ws?ticket=<ticket>`; a ticket is single-use and valid for 30 seconds. Non-browser clients send `Authorization` on the upgrade. A token in `?token=` is refused.

Requests must also come from an allowed `Host` (loopback, the bound address, `DAEMON_ALLOWED_HOSTS` or a paired host) and, from a browser, an allowed `Origin` (the Tauri webview, the Vite dev server, `DAEMON_ALLOWED_ORIGINS` or a paired origin). Bodies must be `application/json`.

| Group | Method & Path | Description |
| :--- | :--- | :--- |
| **Health** | `GET /api/health` | Liveness without a token; version, uptime and DKG state with a token |
| **Pairing** | `POST /api/pairing/start` | Create a one-time pairing code (install token only) |
| | `POST /api/pairing/complete` | Exchange `{ code, deviceName }` for a device token |
| | `GET /api/pairing/devices` / `DELETE /api/pairing/devices/:id` | List or revoke paired devices (install token only) |
| **Items** | `GET /api/items` | List workspace items (supports filtering by mode/status) |
| | `POST /api/items` | Create a note, sticky, reminder, plan, message, or handoff (with optional `attachments`) |
| | `PATCH /api/items/:id` | Update title, body, dueAt, status, checklist, sticky meta, or visibility |
| | `DELETE /api/items/:id` | Delete item from local SQLite |
| | `POST /api/items/:id/anchor-vm` | Request async on-chain DKG `VM` publish (`202` pending job; `dkgUal` set only on finalization) |
| **AI Parser** | `POST /api/parse` | Parse natural language (`ParseIntentRequestSchema`) -> `{ parsed, item? }` |
| **Staging** | `POST /api/staging/upload` | Stage base64 file (max 25 MB, SHA-256 content-addressed) & extract UTF-8 text |
| | `GET /api/staging` | List staged attachments |
| | `DELETE /api/staging/:id` | Delete staged file and DB metadata |
| **Clipboard** | `GET /api/clipboard/history` | List latest 20 secret-filtered clipboard entries |
| | `POST /api/clipboard/history` | Record clipboard entry (`{ skipped: true }` if filtered by `isSensitiveClipboardText`) |
| | `DELETE /api/clipboard/history` | Clear stored clipboard history |
| **History** | `DELETE /api/history/:target` | Clear `message`/`handoff` history for `actorId`, `@handle`, or `all` |
| **Sandbox & Tools** | `GET /api/sandbox/policy` | Return `SandboxPolicy` (`layers` with their guarantees, `osIsolation: false`, `allowedCapabilities`, command-check labels in `forbiddenOperations`, `stagingDir`) |
| | `POST /api/tools/open-captures` | Ensure `Captures` directory exists and open it in the host file manager |
| **Identity** | `GET /api/identity/self` | Get local human identity and registered local agents |
| | `PUT /api/identity/self` | Update local human handle / display name |
| | `POST /api/identity/agents` | Register a local AI agent (`@owner/agent`) |
| | `DELETE /api/identity/agents/:actorId` | Remove a registered local agent |
| **Contacts** | `GET /api/contacts` | List known human and agent contacts |
| | `POST /api/contacts` | Add a contact manually |
| | `POST /api/contacts/import-card` | Import a `dkgmini://actor/...` invite card |
| | `DELETE /api/contacts/:actorId` | Remove a contact |
| **Inbox** | `GET /api/inbox/:handleOrId` | Fetch messages & handoffs for a handle or `actorId` (`?status=...&mode=...`) |
| | `POST /api/inbox/:itemId/ack` | Acknowledge or report completion (`accepted`, `running`, `done`, `failed`) |
| **Handoffs** | `GET /api/handoffs` | List handoff execution runs and statuses |
| | `POST /api/handoffs/:itemId/run` | Start the Agent Runner for a handoff item (`409` with the active run if one exists) |
| | `POST /api/handoffs/:runId/approve` | Approve an `awaiting_approval` run (one start or one step) |
| | `POST /api/handoffs/:runId/reject` | Reject or cancel any unfinished run; the agent is stopped |
| | `POST /api/handoffs/:runId/cancel` | Same as reject, with reason `Cancelled by user` |
| | `GET/PUT /api/handoffs/policy` | Receiver policy: `autoStartSelf`, `autoStartTrustedContacts`, `allowEditsWithoutAsking`, `workspaceRoots` |
| **DKG V10** | `GET /api/dkg/status` | Cached connection state, `healthState`, `peerId`, `contextGraphId`, `queuedSyncCount`, `deadLetterCount` |
| | `POST /api/dkg/sync` | Flush pending `sync_queue`, poll SWM via SPARQL, and check pending VM anchor jobs |
| | `GET /api/dkg/queue` | List pending count and dead-lettered queue entries (`POST .../retry`, `DELETE ...`) |
| | `GET /api/dkg/team` | Read team graph id/role, plus `/invite`, `/join`, `/requests`, `/approve` |
| **Settings** | `GET /api/settings` / `PUT /api/settings` | Read or update daemon runtime preferences |
| **Live Feed** | `POST /api/ws/ticket` | One-time, 30-second ticket for a browser WebSocket |
| | `WS /ws` | Real-time `DaemonWsEvent` JSON stream (`bot_mood`, `item_*`, `handoff_*`, `dkg_status`, `inbox_delivery`, `reminder_alert`, `identity_updated`, `history_cleared`, `staging_updated`, `clipboard_updated`, `peek_notification`) |

---

## Project Structure

```text
DKG Mini/
├── package.json                  # Monorepo scripts (dev, build, test, typecheck, tauri:*)
├── pnpm-workspace.yaml           # Workspace packages declaration
├── tsconfig.base.json            # Shared TypeScript compiler options
├── .env.example                  # Port, AI provider, DKG V10, and SWM passphrase template
├── README.md                     # Project overview & v0.2 setup guide
├── docs/
│   └── PROTOCOL.md               # Actor IDs, Invite Cards, Sandbox, SWM, WS & Tauri v2 IPC specs
├── packages/
│   ├── shared/                   # Zod schemas, identity, micro-tools, secret filter, AES-256-GCM crypto
│   ├── daemon/                   # Local Node.js orchestrator (SQLite, sandbox, staging, AI, DKG V10)
│   └── ui/                       # React 19 + Tailwind + Framer Motion + PWA Dark-2027 frontend
└── src-tauri/                    # Tauri v2 Rust desktop shell (Windows-first + OS abstraction)
    ├── Cargo.toml
    ├── build.rs
    ├── tauri.conf.json
    ├── capabilities/default.json
    ├── icons/                    # PocketBot 32x32.png, 128x128.png, icon.png, icon.ico
    └── src/
        ├── main.rs
        ├── lib.rs
        └── platform/
            ├── mod.rs            # OS abstraction interface (`open_folder`)
            ├── windows.rs        # Windows Explorer (`CREATE_NO_WINDOW`)
            └── fallback.rs       # macOS (`open`) / Linux (`xdg-open`) Phase 2 stub
```

---

## License & OpenDKG

**DKG Mini** is free software licensed under the **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)**.

- **OpenDKG Website:** <https://opendkg.org/>
- **DKG Mini Repository:** <https://github.com/OpenDKG/DKG-Mini>
- **OpenDKG GitHub:** <https://github.com/OpenDKG>
- **Support / Donate:** <https://opendkg.org/donate/>
- **ETH Donation Address:** `0xFac745f39D832BC6A7B6D7F306928aBDC2C6a8ED`
