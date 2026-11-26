# DKG Mini — Cozy Sidecar AI Companion & OriginTrail DKG V10 Workspace

[![Tauri v2](https://img.shields.io/badge/Desktop-Tauri%20v2-24C8DB?style=flat-square&logo=tauri)](https://v2.tauri.app/)
[![React 19](https://img.shields.io/badge/UI-React%2019%20%2B%20Motion-61DAFB?style=flat-square&logo=react)](https://react.dev/)
[![Node.js 22+](https://img.shields.io/badge/Daemon-Node.js%2022%2B%20SQLite-339933?style=flat-square&logo=node.js)](https://nodejs.org/)
[![OriginTrail DKG V10](https://img.shields.io/badge/Knowledge-OriginTrail%20DKG%20V10%20(WM%2FSWM%2FVM)-8B5CF6?style=flat-square)](https://origintrail.io/)
[![Encryption](https://img.shields.io/badge/SWM%20Privacy-AES--256--GCM-10B981?style=flat-square)](#dkg-v10-memory-tiers--privacy-model)

**DKG Mini** is a lightweight, edge-docked AI companion and collaborative workspace for **Windows, Linux, and macOS** (built with **Tauri v2**) and **Android / iOS** (as an installable **PWA**). It pairs instant local **SQLite** persistence (`< 10 ms`) with **OriginTrail DKG V10** (`WM` Working Memory, `SWM` Shared Working Memory, and `VM` Verifiable Memory) so humans and AI coding agents can share encrypted notes, stickies, reminders, plans, messages, and guarded agent handoffs without gas fees on day-to-day collaboration.

---

## Architecture

```text
+-----------------------------------------------------------------------------+
| FRONTEND CLIENTS (packages/ui — React 19 + TS + Tailwind + Motion + PWA)    |
|  +-- Desktop Sidecar (src-tauri / Tauri v2): 72x124 Edge Pill <-> 450x660   |
|  +-- Mobile / Web PWA: HTTPS via Tailscale Serve or Cloudflare Tunnel       |
+--------------------------------------+--------------------------------------+
                                       | HTTP + WebSocket (127.0.0.1:43110)
                                       v
+-----------------------------------------------------------------------------+
| SIDECAR DAEMON (packages/daemon — Node.js / TypeScript Orchestrator)        |
|  +-- 1. Fast Store (node:sqlite WAL): items, identities, inbox, sync_queue  |
|  +-- 2. Identity & Inbox: @human, @owner/agent, dkgmini://actor/... cards   |
|  +-- 3. Ban-Safe AI Parser & Guarded Runner (OpenCode / API Key / Ollama)   |
|  +-- 4. Reminder Scheduler (15s tick -> alert mood + native notification)   |
|  +-- 5. OriginTrail DKG V10 Bridge (http://127.0.0.1:9200)                  |
|         +-- WM  (Working Memory): local JSON-LD / RDF knowledge assets      |
|         +-- SWM (Shared Working Memory): AES-256-GCM P2P team sync (0 gas)  |
|         +-- VM  (Verifiable Memory): explicit on-chain UAL anchoring        |
+-----------------------------------------------------------------------------+
```

---

## Axiom × Cozy 6-Mode Showcase

DKG Mini blends crisp glassmorphism (`Manrope` + `JetBrains Mono`, `backdrop-blur-2xl`, `1px` specular borders) with a warm, expressive **PocketBot** mascot. Switching modes smoothly morphs the entire sidecar window's radial glow, surface tint, border highlight, and PocketBot antenna/visor accent across **Twilight Cozy** (default dark glass) and **Soft Cloud** (light glass).

| Mode | Label | Eyebrow | Accent Palette | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `note` | **Notes** | `WORKING MEMORY` | Mint / Emerald (`#34d399` / `#10b981`) | Structured thoughts, GraphRAG notes, and optional VM anchoring |
| `sticky` | **Stickies** | `PINBOARD` | Sunny Mango / Amber (`#facc15` / `#fb923c`) | Playful tilted pinboard cards (`sun`, `peach`, `mint`, `sky`, `rose`, `lavender`) |
| `reminder` | **Reminders** | `TEMPORAL TRIGGER` | Warm Peach / Gold (`#fbbf24` / `#f97316`) | Quick time chips, due triggers, and desktop/PWA chime alerts |
| `plan` | **Plans** | `EXECUTION GRAPH` | Sky Cyan / Azure (`#38bdf8` / `#06b6d4`) | Interactive checklists with animated SVG progress tracking |
| `message` | **Mail & Chat** | `SWM CORRESPONDENCE` | Rose Pink / Berry (`#f472b6` / `#ec4899`) | Encrypted team correspondence between humans and AI agents |
| `handoff` | **Agent Handoff** | `AUTONOMOUS DELEGATION` | Electric Lavender (`#a78bfa` / `#8b5cf6`) | Guarded task delegation with live logs and HITL Approve/Reject |

---

## PocketBot States

The custom animated SVG mascot (**PocketBot**) lives in both the collapsed edge pill and the expanded panel header, reflecting live daemon and UI state via `BotMood`:

| Mood | Trigger & Behavior |
| :--- | :--- |
| `idle` | Gentle vertical float, periodic eye blink, soft antenna pulse |
| `peeking` | Hovering the edge pill tilts PocketBot outward from the screen edge |
| `listening` | Typing in Magic Input shifts eye pupils and lights the antenna in the active mode color |
| `thinking` | AI Intent Parser or Agent Runner is processing (animated visor waves + aura) |
| `sending` | Dispatching an item or SWM packet (paper-plane / energy launch animation) |
| `happy` | Task saved, handoff accepted, or run completed (happy arc eyes + sparkles) |
| `alert` | 15s reminder trigger or incoming inbox delivery (amber glow + chime) |
| `error` | Circuit-breaker trip or daemon/DKG error (head shake + `@ _ @` visor) |

---

## Human & Agent ID / Inbox Sharing Workflow

Every participant—human or AI agent—has a typed identity (`ActorIdentity`), a readable handle, and a unique actor ID (`dkgm_u_...` for humans, `dkgm_a_...` for agents):

1. **Configure your identity**: Set your own human handle (e.g., `@owner` or `@marko`) and register local agents (e.g., `@owner/opencode`, `@owner/antigravity`, `@owner/claude-code`, `@agent:reviewer`).
2. **Share Invite Cards**: Generate a compact URI (`dkgmini://actor/<base64url>`) encoding `actorId`, `kind`, `handle`, `displayName`, `agentRuntime`, `dkgPeerId`, and `capabilities`.
3. **Import contacts**: Paste a teammate's or remote agent's `dkgmini://actor/...` card into the Identity & Contacts drawer (`POST /api/contacts/import-card`) and set their trust level (`trusted`, `known`, or `external`).
4. **Poll or receive inboxes**: Any human or autonomous agent daemon can fetch work addressed to it via `GET /api/inbox/:handleOrId` and acknowledge progress via `POST /api/inbox/:itemId/ack` (`accepted` -> `running` -> `done` / `failed`).

See [docs/PROTOCOL.md](docs/PROTOCOL.md) for full schemas, handle validation regexes, and wire examples.

---

## DKG V10 Memory Tiers & Privacy Model

| Layer | Role | Cost / Persistence | How DKG Mini Uses It |
| :--- | :--- | :--- | :--- |
| **SQLite (WAL)** | Instant local store | `0 gas`, permanent on disk | Primary <10ms store for all modes, reminders, handoff logs, and `sync_queue` |
| **DKG `WM`** | Working Memory | `0 TRAC`, local Oxigraph RDF/JSON-LD | Stores personal/team knowledge assets via `POST /api/knowledge-assets` |
| **DKG `SWM`** | Shared Working Memory | `0 TRAC`, TTL-bounded P2P GossipSub | Syncs team messages/plans/handoffs across subgraphs (`chat`, `tasks`, `decisions`, `code`, `meta`) |
| **DKG `VM`** | Verifiable Memory | On-chain UAL publish (explicit) | Optional promotion via `POST /api/items/:id/anchor-vm` storing `dkgUal` |

### SWM Confidentiality (`AES-256-GCM`)

OriginTrail DKG V10 `SWM` cryptographically signs gossip envelopes (`GossipEnvelope`), but payloads are not encrypted by default. **DKG Mini encrypts all SWM item payloads before they leave the daemon**:

- A 256-bit symmetric key is derived from `TEAM_SWM_PASSPHRASE` using **HKDF-SHA256** (`salt = "dkg-mini-swm-v1-salt"`, `info = "aes-256-gcm-payload"`).
- Payloads are encrypted with **AES-256-GCM** using a fresh 12-byte random IV and 16-byte authentication tag.
- Only routing metadata (`packetId`, `mode`, `subGraph`, `senderId`, `senderHandle`, `recipientId`, `recipientHandle`, `timestamp`) stays unencrypted in the wire header so receiving nodes can filter and route packets.
- Decrypted packets received from `SWM` are immediately persisted into local SQLite before the SWM TTL expires. If the DKG node (`127.0.0.1:9200`) is offline, writes queue in `sync_queue` and flush when connectivity returns.

---

## Ban-Safe AI & Agent Guardrails

- **Official & Local Providers Only**: Supports `opencode serve` (`OPENCODE_URL`), official API-key providers (`AI_PROVIDER_API_KEY` for OpenRouter / Anthropic / Gemini), local `Ollama` (`OLLAMA_HOST`), plus a fast deterministic heuristic fallback validated with **Zod**. Consumer subscription OAuth scraping is strictly prohibited.
- **Execution Bounds**: Every agent handoff enforces `maxSteps` (default `15`, max `50`) and `stepTimeoutMs` (default `60000`).
- **Circuit Breaker**: Automatically halts execution and emits `bot_mood: 'error'` if an agent repeats the same error 3 times consecutively.
- **Human-in-the-Loop (HITL)**: Pauses in `awaiting_approval` for `requireApproval: true` or destructive patterns (`rm -rf`, `git push --force`, `del /f`, `format`, `shutdown`) until explicitly approved (`POST /api/handoffs/:runId/approve`) or rejected (`POST /api/handoffs/:runId/reject`).

---

## External Runtime Storage (`H:\DKG-Mini-Runtime`)

To keep the Git repository clean and free of multi-gigabyte Rust targets, SQLite databases, and pnpm caches, runtime state and build caches are kept outside the repository on `H:\DKG-Mini-Runtime`:

```text
H:\DKG-Mini-Runtime\
├── env.ps1                 # PowerShell environment script (dot-source before cargo/pnpm/node)
├── data\                   # DKG_MINI_DATA_DIR (SQLite DB, WAL/SHM, runtime logs)
└── cargo-target\           # CARGO_TARGET_DIR (all Tauri/Rust build artifacts; never in src-tauri/target/)
```

Dot-source the environment before running Cargo or daemon commands on Windows:

```powershell
. H:\DKG-Mini-Runtime\env.ps1
```

---

## Quick Start

### Prerequisites

- **Node.js `>= 22.13`** (uses built-in `node:sqlite` `DatabaseSync`)
- **pnpm `>= 10`** (`packageManager: pnpm@11.21.0`)
- **Rust + Cargo** (for `src-tauri` desktop shell)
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

```powershell
. H:\DKG-Mini-Runtime\env.ps1
pnpm dev:tauri

# Verify Rust shell without creating src-tauri/target/:
pnpm tauri:check

# Build native installer (.msi / .exe / .AppImage / .deb / .dmg):
pnpm tauri:build
```

**Desktop Controls:**
- **Collapsed Edge Pill:** `72×124` transparent, always-on-top, frameless pill docked to the active monitor's right or left work-area edge.
- **Expanded Sidecar:** `450×660` glass panel anchored cleanly to the docked edge.
- **Global Shortcut:** `Alt+Space` (automatic fallback `Ctrl+Shift+Space`) toggles the panel.
- **System Tray Menu:** `Toggle Pocket Bot`, `Dock Right`, `Dock Left`, `Quit`.
- **Command Palette:** `Ctrl+K` / `Cmd+K` searches items, contacts/agents, and modes.

### 4. Mobile PWA over Tailscale or Cloudflare Tunnel

Because mobile devices do not run a background DKG V10 node, install `packages/ui` as a PWA on Android (Chrome) or iOS (Safari -> *Add to Home Screen*) and connect it securely to your home/VPS daemon:

1. Set a strong `DEVICE_BEARER_TOKEN` in `.env` on the host running `@dkg-mini/daemon`.
2. Expose the daemon (and/or built UI) over **Tailscale Serve** (`tailscale serve https / http://127.0.0.1:43110`) or **Cloudflare Tunnel** (`cloudflared tunnel --url http://127.0.0.1:43110`).
3. Open the PWA **Settings** modal on your phone, enter the HTTPS Daemon URL and `DEVICE_BEARER_TOKEN`, and tap **Save**.

### 5. Build & Test

```powershell
pnpm build
pnpm test
pnpm typecheck
```

---

## REST & WebSocket API Reference (`127.0.0.1:43110`)

When `DEVICE_BEARER_TOKEN` is configured, include `Authorization: Bearer <token>` on `/api/*` requests.

| Group | Method & Path | Description |
| :--- | :--- | :--- |
| **Health** | `GET /api/health` | Daemon status, uptime, and storage health |
| **Items** | `GET /api/items` | List workspace items (supports filtering by mode/status) |
| | `POST /api/items` | Create a note, sticky, reminder, plan, message, or handoff |
| | `PATCH /api/items/:id` | Update title, body, dueAt, status, checklist, sticky meta, or visibility |
| | `DELETE /api/items/:id` | Delete item from local SQLite |
| | `POST /api/items/:id/anchor-vm` | Promote an item to on-chain DKG `VM` and persist `dkgUal` |
| **AI Parser** | `POST /api/parse` | Parse natural language (`ParseIntentRequestSchema`) -> `{ parsed, item? }` |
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
| | `POST /api/handoffs/:itemId/run` | Trigger local Agent Runner for a handoff item |
| | `POST /api/handoffs/:runId/approve` | Approve an `awaiting_approval` run |
| | `POST /api/handoffs/:runId/reject` | Reject an `awaiting_approval` run |
| **DKG V10** | `GET /api/dkg/status` | Connection state, `peerId`, `contextGraphId`, and `queuedSyncCount` |
| | `POST /api/dkg/sync` | Flush offline `sync_queue` and poll SWM subgraphs |
| **Settings** | `GET /api/settings` / `PUT /api/settings` | Read or update daemon runtime preferences |
| **Live Feed** | `WS /ws` | Real-time `DaemonWsEvent` JSON stream (`bot_mood`, `item_*`, `handoff_*`, `dkg_status`, `inbox_delivery`, `reminder_alert`, `identity_updated`) |

---

## Project Structure

```text
DKG Mini/
├── package.json                  # Monorepo scripts (dev, build, test, typecheck, tauri:*)
├── pnpm-workspace.yaml           # Workspace packages declaration
├── tsconfig.base.json            # Shared TypeScript compiler options
├── .env.example                  # Port, AI provider, DKG V10, and SWM passphrase template
├── README.md                     # Project overview & setup guide
├── docs/
│   └── PROTOCOL.md               # Actor IDs, Invite Cards, Inbox, & Encrypted SWM wire protocol
├── packages/
│   ├── shared/                   # Zod schemas, identity/invite-card helpers, AES-256-GCM crypto
│   ├── daemon/                   # Local Node.js orchestrator (SQLite, AI, Scheduler, DKG V10)
│   └── ui/                       # React 19 + Tailwind + Framer Motion + PWA frontend
└── src-tauri/                    # Tauri v2 Rust desktop shell (edge docking, shortcuts, tray)
    ├── Cargo.toml
    ├── build.rs
    ├── tauri.conf.json
    ├── capabilities/default.json
    ├── icons/                    # PocketBot 32x32.png, 128x128.png, icon.png, icon.ico
    └── src/
        ├── main.rs
        └── lib.rs
```
