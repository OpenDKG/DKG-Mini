# Third-Party Notices

This repository incorporates open-source packages resolved via `pnpm-lock.yaml` and `src-tauri/Cargo.lock`. Complete license texts remain with each upstream package's distribution files.

## Direct JavaScript / TypeScript Dependencies

| Package | Constraint | Notice |
| :--- | :--- | :--- |
| `@tauri-apps/api` | `^2.12.5` | See package manifest in `node_modules/@tauri-apps/api/package.json` |
| `clsx` | `^2.1.1` | See package manifest in `node_modules/clsx/package.json` |
| `lucide-react` | `^1.81.0` | See package manifest in `node_modules/lucide-react/package.json` |
| `motion` | `^14.14.0` | See package manifest in `node_modules/motion/package.json` |
| `react` | `^19.3.1` | See package manifest in `node_modules/react/package.json` |
| `react-dom` | `^19.3.1` | See package manifest in `node_modules/react-dom/package.json` |
| `tailwind-merge` | `^3.7.1` | See package manifest in `node_modules/tailwind-merge/package.json` |
| `zod` | `^3.25.67` | See package manifest in `node_modules/zod/package.json` |

## Core Rust / Tauri Crates (from `src-tauri/Cargo.lock`)

Total resolved crates in `src-tauri/Cargo.lock`: 468. Key runtime crates:

| Crate | Version | Notice |
| :--- | :--- | :--- |
| `hyper` | `1.13.0` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `hyper-util` | `0.1.21` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `reqwest` | `0.13.5` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde` | `1.0.229` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde_core` | `1.0.229` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde_derive` | `1.0.229` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde_derive_internals` | `0.29.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde_json` | `1.0.154` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde_repr` | `0.1.21` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde_spanned` | `1.1.3` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde_with` | `3.25.0` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde_with_macros` | `3.25.0` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `serde-untagged` | `0.1.9` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tao` | `0.37.3` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tao-macros` | `0.1.4` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri` | `2.12.7` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-build` | `2.7.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-codegen` | `2.7.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-macros` | `2.7.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-plugin` | `2.7.4` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-plugin-clipboard-manager` | `2.5.0` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-plugin-global-shortcut` | `2.4.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-plugin-notification` | `2.8.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-plugin-single-instance` | `2.5.5` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-runtime` | `2.12.4` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-runtime-wry` | `2.12.5` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-utils` | `2.10.4` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-winres` | `0.3.7` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tauri-winrt-notification` | `0.8.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tokio` | `1.54.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `tokio-util` | `0.7.20` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows` | `0.62.2` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows_aarch64_gnullvm` | `0.52.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows_aarch64_msvc` | `0.52.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows_i686_gnu` | `0.52.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows_i686_gnullvm` | `0.52.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows_i686_msvc` | `0.52.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows_x86_64_gnu` | `0.52.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows_x86_64_gnullvm` | `0.52.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows_x86_64_msvc` | `0.52.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-collections` | `0.3.2` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-core` | `0.62.2` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-future` | `0.3.2` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-implement` | `0.60.2` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-interface` | `0.59.3` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-link` | `0.2.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-numerics` | `0.3.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-result` | `0.4.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-strings` | `0.5.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-sys` | `0.61.2` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-targets` | `0.52.6` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-threading` | `0.2.1` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `windows-version` | `0.1.7` | Declared in `src-tauri/Cargo.lock` (crates.io) |
| `wry` | `0.57.4` | Declared in `src-tauri/Cargo.lock` (crates.io) |
