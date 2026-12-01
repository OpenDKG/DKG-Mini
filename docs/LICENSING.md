# Licensing Guide

## Primary License

All first-party source files in **DKG Sidekick** (`packages/shared`, `packages/daemon`, `packages/ui`, `packages/auth-worker`, `src-tauri`, `scripts`, `e2e`, `website`) are distributed under **`GPL-3.0-or-later`** (GNU General Public License v3.0 or any later version; see [LICENSE](../LICENSE) and [NOTICE](../NOTICE)).

New tracked `.ts`, `.tsx`, `.rs`, and `.mjs` files must carry the standard SPDX header on line 1 (or line 2 below a shebang):

```text
// SPDX-License-Identifier: GPL-3.0-or-later
```

## Bundled & Optional Runtimes

1. **Bundled Node.js 22 Sidecar:** Desktop installers bundle the official Node.js binary (`src-tauri/binaries/dkg-mini-daemon-*`) together with its upstream MIT license file at `src-tauri/resources/daemon/NODE_LICENSE` (`daemon/NODE_LICENSE` inside packaged resources).
2. **Optional On-Demand DKG Node (`@origintrail-official/dkg`):** Installed only when explicitly requested by the user into `<dataDir>/dkg-node` (see `packages/daemon/src/dkg/node-supervisor.ts`).
3. **Optional On-Demand Umanitek Agent Blackbox (`umanitek/agent-blackbox`):** Installed only when explicitly requested by the user into `<dataDir>/blackbox` via `packages/daemon/src/security/blackbox-runtime.ts`.
4. **Third-Party Packages & Rust Crates:** Listed in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
