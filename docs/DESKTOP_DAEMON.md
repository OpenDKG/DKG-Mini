# Desktop app: bundled daemon

How the installed **DKG Sidekick** app runs `@dkg-mini/daemon` with no setup. Code: `src-tauri/src/daemon/`, `src-tauri/src/paths.rs`, `scripts/prepare-sidecar.mjs`.

## What ships

| File in the installer | Source |
|---|---|
| `dkg-mini-daemon[.exe]` next to the app binary | Official Node.js 22.23.5 binary for the target, SHA-256 pinned in `scripts/prepare-sidecar.mjs`, renamed (signature intact) |
| `daemon/dist/index.js` (resources) | esbuild bundle of `packages/daemon` with `@dkg-mini/shared` and zod (`packages/daemon/scripts/bundle.mjs`) |
| `daemon/package.json` | Name, version and `"type": "module"` (the daemon reads its version from it) |
| `daemon/exit-with-parent.cjs` | Preload: when the shell's stdin pipe closes, run the daemon's SIGTERM shutdown |
| `daemon/NODE_LICENSE` | Node.js licence (MIT, with its bundled third-party licences) |

`pnpm sidecar` stages these into `src-tauri/binaries/` and `src-tauri/resources/daemon/` (git-ignored); `tauri build` and `tauri dev` run it first. Offline: `DKG_MINI_SIDECAR_NODE=/path/to/node pnpm sidecar`.

Why not a Node single-executable (SEA): measured on Linux it saves about 10 MB of RSS (61 vs 71 MB idle) at the same size and start time, but it modifies the signed Node binary (macOS needs re-signing, Windows loses the Node.js signature), needs a CommonJS entry in Node 22, and breaks `index.ts`'s `argv[1]` entry check. Revisit with a SEA-friendly entry point.

## Lifecycle

1. **Data dir** (`paths.rs`): `DKG_MINI_DATA_DIR`, else the OS app-local-data folder (see README "Where Data Lives"). One-time migration from `~/.dkg-mini` or `H:\DKG-Mini-Runtime\data`: rename when possible, else copy (original kept); `migrated-from.txt` marks it done. If migration fails the app keeps using the old folder.
2. **Orphan reap**: if `daemon.json` names a live process whose executable is our sidecar, it is stopped first.
3. **Port**: `DKG_MINI_DAEMON_PORT`, else the last port in `daemon.json`, else 43110; if that cannot be bound, any free loopback port.
4. **Spawn**: hidden (no console on Windows), `DAEMON_HOST=127.0.0.1`, `DAEMON_PORT`, `DKG_MINI_DATA_DIR`, `DKG_MINI_CONNECTION_FILE=<data>/connection.json`, `DKG_MINI_EXIT_WITH_PARENT=1`; `NODE_OPTIONS`/`NODE_PATH` removed. Output goes to `<data>/logs/daemon.log` (rotated at 5 MB).
5. **Tied to the shell**: Windows Job Object (kill on close), Linux `PR_SET_PDEATHSIG`, and on every OS the stdin pipe (closed when the shell exits, then the preload runs a graceful shutdown).
6. **Ready**: `GET /api/health` every 100 ms, up to 20 s. The pill is shown after ready (or after 15 s, so a broken daemon still gets a visible app).
7. **Supervise**: checked once a second. On exit: restart after 0.5 s, 1, 2, 4, 8, 16, 30 s. A run longer than 60 s resets the count; after 8 failed starts in a row the state becomes `failed`.
8. **Quit**: on app exit the shell closes stdin, sends SIGTERM (Unix), waits up to 5 s, then kills and reaps.
9. **Single instance**: `tauri-plugin-single-instance`; a second launch focuses the running app and exits.

## Webview interface

- `invoke('daemon_connection')` → `{ url, token }`. Waits until the daemon is healthy (up to 20 s); rejects with `daemon_unavailable: …`. `token` comes from the daemon's `connection.json` when it writes one (empty otherwise).
- `invoke('daemon_status')` → `{ state: 'starting' | 'running' | 'restarting' | 'failed' | 'stopped', … }`.
- Events: `daemon://status` (same shape), `daemon://connection` (`{ url, token }` after every (re)start).

## Development

- `DKG_MINI_EXTERNAL_DAEMON_URL` (+ `DKG_MINI_EXTERNAL_DAEMON_TOKEN`): use an already running daemon; nothing is spawned.
- `DKG_MINI_DAEMON_PORT`: preferred port for the bundled daemon.
- CI (`.github/workflows/ci.yml`, job `tauri`) installs each artifact on a clean runner and runs `scripts/smoke-installed.mjs`.
