<div align="center">

<img src="docs/assets/social-preview.png" alt="Pixweft: cross-device pixel art and frame-by-frame animation editor" width="100%">

# Pixweft

**A free, open-source pixel art editor and pixel animation software for desktop and mobile**

Keep working on the same `.pxproj` project across Windows, Linux, macOS and Android apps. The website only keeps a simplified browser test entry (not a supported product form or PWA service). Read-only `.aseprite` import, local-first, no account, no backend, no telemetry. Free and open source under MPL-2.0.

<sub>Formerly named Dotweave; renamed to Pixweft in December 2026. Current releases, docs and downloads use Pixweft.</sub>

[![License](https://img.shields.io/badge/license-MPL--2.0-3b82f6.svg)](LICENSE)
[![Release](https://img.shields.io/badge/release-v0.1.13-56a8ff.svg)](https://github.com/phonedu/Pixweft/releases)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20Linux%20%7C%20macOS%20%7C%20Android-555.svg)](https://github.com/phonedu/Pixweft/releases)
[![Rust + WASM](https://img.shields.io/badge/core-Rust%20%2B%20WASM-orange.svg)](https://www.rust-lang.org/)

[Website test entry](https://phonedu.github.io/Pixweft/app/) · [Website](https://phonedu.github.io/Pixweft/) · [Compare pixel art editors](https://phonedu.github.io/Pixweft/alternatives.html) · [简体中文](README.md) · [Download latest](https://github.com/phonedu/Pixweft/releases/latest) · [User guide](docs/USER-GUIDE.md) · [Features](docs/FEATURES.md) · [FAQ](docs/FAQ.md) · [Support](#support)

</div>

## Why Pixweft

- **Continue on any device**: sketch on the desktop, add touches on your phone. One `.pxproj` opens in Windows, Linux, macOS (Apple Silicon) and Android apps; the website also offers a simplified test entry (not a supported product form).
- **Pixel art and frame-by-frame animation in one loop**: pencil/eraser/fill/shapes/symmetry/reference image, selections and transforms, layer groups, six blend modes, linked cels, timeline, tags and onion skin; export PNG, GIF, APNG and sprite sheet PNG+JSON.
- **Free, open source and local-first**: MPL-2.0, no account, no cloud backend, no telemetry. Autosave, recovery snapshots and conflict copies stay on your device; project data does not leave it by default.
- **Takes in other people's projects**: read-only `.aseprite` import (new project + loss report); `.pxproj` is a frozen public format (`schemaVersion = 10`) with lossless round-trip.

## Preview

<p align="center">
  <img src="docs/assets/demo.gif" alt="Pixweft drawing and frame animation demo" width="720">
</p>

| Desktop editor | Mobile |
|---|---|
| ![Desktop editor](docs/assets/screenshots/editor-desktop.png) | <img src="docs/assets/screenshots/editor-mobile.png" width="260" alt="Mobile editor"> |

| Export and attribution | Themes |
|---|---|
| ![Export dialog](docs/assets/screenshots/export-dialog.png) | ![Theme settings](docs/assets/screenshots/theme-settings.png) |

| Home and project library | New project |
|---|---|
| ![Home and project library](docs/assets/screenshots/home.png) | ![New project](docs/assets/screenshots/new-project.png) |

Screenshots are from the real app; the sample project is “Starling”.

## Two-minute start

1. **Download or try**: grab the installer for your platform from “Download and install” below; to preview the UI first, open the [website test entry](https://phonedu.github.io/Pixweft/app/) (browser-local test only, not a supported product form or PWA service).
2. **Create or import**: the app opens on the home screen. Start a new project (size presets or custom width/height), or go to **Settings → Import & storage** to bring in an existing `.pxproj`, PNG or `.aseprite`.
3. **Draw**: `B` pencil, `E` eraser, `G` fill, `I` eyedropper; `Ctrl/Cmd+Z` undo; **More → Show timeline** opens frame-by-frame animation.
4. **Save and move**: autosave writes only to the current device's local library. To move across devices or shells, use **Export project** to get a `.pxproj` and import it on the other side.

Full controls, shortcuts and data notes are in the [User guide](docs/USER-GUIDE.md) and [Data and sync](docs/DATA-AND-SYNC.md).

## Download and install

Get installers, `SHA256SUMS` and release notes from [GitHub Releases](https://github.com/phonedu/Pixweft/releases/latest). The links below are fixed `releases/latest/download/<file>` URLs; releases publish one stable-named asset per platform, without versioned duplicate copies.

| Platform | Download | Type |
|---|---|---|
| Windows 10/11 x64 | [`Pixweft-windows-x64-setup.exe`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-windows-x64-setup.exe) | Unsigned installer |
| macOS 11+ Apple Silicon | [`Pixweft-macos-arm64.dmg`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-macos-arm64.dmg) | Apple Silicon only |
| Linux x64 | [`Pixweft-linux-x64.deb`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-linux-x64.deb) / [`Pixweft-linux-x64.AppImage`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-linux-x64.AppImage) | deb / AppImage, unsigned |
| Android 7.0+ arm64 | [`Pixweft-android-arm64.apk`](https://github.com/phonedu/Pixweft/releases/latest/download/Pixweft-android-arm64.apk) | arm64, self-signed sideload |

> The website `/app/` is only a simplified browser test entry (not a supported product form): projects live in the current browser only, and PWA install/offline/sync or long-term data are not promised. Use the app installers above for real work.

### Windows

- Run `Pixweft-windows-x64-setup.exe`; it installs for the current user without administrator rights.
- The installer is unsigned. SmartScreen may say “Windows protected your PC”; choose **More info → Run anyway**. Windows 11 Smart App Control may block unsigned apps without a per-app exception; turn Smart App Control off temporarily if needed.
- If WebView2 is missing, the installer runs Microsoft’s WebView2 bootstrapper (needs network); for offline installation, install WebView2 Runtime first.

### macOS

- Only Apple Silicon is supported (M series, macOS 11+). Intel/x86_64 and universal builds are not provided.
- Download `Pixweft-macos-arm64.dmg`, open it, and drag `Pixweft.app` into Applications.
- The app is ad-hoc signed and not notarized. On first launch, if macOS blocks it: macOS 15+ open **System Settings → Privacy & Security → Open Anyway**; older macOS right-click the app and choose **Open**. If still blocked, run `xattr -dr com.apple.quarantine /Applications/Pixweft.app` in Terminal and try again (usually once per user; may reappear after an update or re-download).
- No Mac App Store package and no in-app auto-update; update by downloading a newer DMG and replacing `/Applications/Pixweft.app`.

### Linux

- `.deb`: `sudo apt install ./Pixweft-linux-x64.deb`. Requires `libwebkit2gtk-4.1-0` and GTK3 (provided by Ubuntu 22.04/24.04 repositories).
- `.AppImage`: `chmod +x Pixweft-linux-x64.AppImage`, then run it. It also needs system `libwebkit2gtk-4.1-0`; if FUSE is unavailable, install `libfuse2` or run with `--appimage-extract-and-run`.

### Android

- Install `Pixweft-android-arm64.apk`. You may need to allow “Install unknown apps” for the file manager or browser first.
- Self-signed with a local keystore (APK Signature Scheme v2). Not distributed through app stores; no in-app auto-update. Upgrades must use an APK signed with the same key.
- Android saves through the system document picker (SAF truncating write, not POSIX atomic replace); a failed save may leave a partial file, so keep the previous export as backup.
- Uninstalling the app or clearing app data removes local projects and snapshots; export `.pxproj` backups first. The system WebView must remain available (the editor works offline).

### iPad / iPhone

- No iOS/iPadOS app is provided. The website `/app/` is only a desktop-oriented simplified test entry, not a supported iPad/iPhone alternative.

### Data reminders

- Projects live only on this device (IndexedDB in the desktop WebView, Android WebView or browser test entry). Before uninstalling, clearing site/app data or switching devices, export `.pxproj` files or use the all-projects ZIP backup.
- Desktop app, Android APK and the browser test entry do not share local project libraries, themes/preferences or sync credentials; export `.pxproj` from the old shell and import it into the new one.

## How it compares

| Project | License / price | Platforms | Main differences from Pixweft |
|---|---|---|---|
| **Pixweft** | MPL-2.0, free and open source | Windows, Linux, macOS (Apple Silicon), Android | Same `.pxproj` on desktop and mobile apps; website keeps a simplified test entry only; local-first, no account; read-only `.aseprite` import; smaller feature set than mature editors (no indexed color, tilemap or scripting; headless CLI is source-build only) |
| [Aseprite](https://www.aseprite.org/) | Proprietary, $19.99 one-time (source readable) | Windows, macOS, Linux (no official mobile/web app) | Broad, mature feature set: indexed color, tilemaps, Lua scripting, CLI, slices and extensions. Pixweft does not replace those workflows, but can import `.aseprite` read-only to get started |
| [Pixelorama](https://pixelorama.org/) | MIT, free and open source | Windows, Linux, macOS, Web (experimental Android) | More features (3D layers, tilemaps, shader effects, extension API, keyframe timeline), desktop-first. Pixweft is lighter and focuses on touch and the same project across devices |
| [Piskel](https://www.piskelapp.com/) | Apache-2.0, free and open source | Web, Windows, macOS, Linux (no mobile app) | Lightweight, basic pixel art and animation starter; Pixweft adds layer groups/blend modes, linked cels, custom themes, read-only `.aseprite` import and mobile |
| [Resprite](https://resprite.fengeon.com/) | Proprietary, paid (subscription or one-time, free trial) | iOS/iPadOS, Android, desktop (Steam) | Rich mobile feature set (filters, fonts, bead patterns, etc.); Pixweft is free and open source, uses one project across desktop and Android apps, and is local-first |

> Public information as of December 2026; features and prices are subject to each project's official site. For Pixweft's full capabilities and boundaries, see [Features](docs/FEATURES.md) and [Limits](docs/LIMITS.md).

## Highlights

- **Pixel drawing**: pencil, eraser, fill, eyedropper, hollow line/rectangle/ellipse, symmetry, pixel grid and reference images.
- **Selection and transforms**: rectangle/ellipse/lasso/magic wand, move/nudge, flip/rotate/scale, crop, in-app clipboard.
- **Layers and animation**: layer groups, six blend modes, linked cels, multi-frame timeline, per-frame duration, tags and playback direction, onion skin, FPS preview.
- **Colors and themes**: HSV/RGB/HEX/Alpha, palette and `.gpl` import/export, fixed system/dark/light themes plus removable high-contrast/custom themes and the [theme repository](https://github.com/phonedu/Pixweft-themes), workspace background.
- **Import and export**: lossless `.pxproj`, PNG, GIF, APNG, sprite sheet PNG+JSON, ZIP backup of all projects, and read-only `.aseprite` import from Settings (new project + loss report).
- **Cross-device**: Windows NSIS, Linux deb/AppImage, macOS Apple Silicon DMG and Android arm64 APK share one Rust/WASM core; the website also keeps a simplified browser test entry.
- **Local first**: autosave, recovery snapshots, conflict copies; optional private-repository (Gitee / GitHub) project-library sync for desktop/Android apps (the website test entry is not a supported sync surface), plus WebDAV on desktop/Android; off by default.

Out of scope: accounts/cloud backend, real-time collaboration, non-pixel painting, indexed color, layer styles, tilemaps, PSD/Tiled, and `.aseprite` write-back. See [docs/LIMITS.md](docs/LIMITS.md) for the full boundary.

## Data and format

- **`.pxproj`**: ZIP container, public format frozen at `schemaVersion = 10`; layers, frames, cels, tags, palette, background, author fields and unknown resources round-trip losslessly. See [docs/FORMAT.md](docs/FORMAT.md).
- **Local data**: autosave writes to the current desktop/Android WebView or browser test entry IndexedDB; those stores are separate. Clearing site/app data or uninstalling removes that store's records. See [docs/DATA-AND-SYNC.md](docs/DATA-AND-SYNC.md).
- **Backup**: a single-file, directly re-importable full backup is an exported `.pxproj`; the all-projects ZIP backup exports every project's `.pxproj` plus `backup.json` (in v0.1.11, unzip and import the `.pxproj` files one by one); PNG/GIF/APNG/sprite sheets are deliverables only and cannot restore layers or frames.

## Documentation

Most detailed guides are currently in Chinese; this README summarizes installation and core usage for English readers.

| Topic | Start here |
|---|---|
| Getting started, concepts and FAQ | [User guide](docs/USER-GUIDE.md) · [Features](docs/FEATURES.md) · [FAQ](docs/FAQ.md) |
| Data, backup, cross-device and recovery | [Data and sync](docs/DATA-AND-SYNC.md) · [Recovery](docs/RECOVERY.md) · [Limits](docs/LIMITS.md) |
| Architecture, format and UI system | [Architecture](docs/ARCHITECTURE.md) · [Format](docs/FORMAT.md) · [UI system](docs/UI-SYSTEM.md) |
| Headless CLI, command schema and QA batch | [CLI contract](docs/CLI.md) (source build only, not bundled with installers) |
| Local MCP and tool access | [MCP contract](docs/MCP.md) (`pixel-ai`, source build only, loopback only, not bundled with installers) |
| Theme repository | [Pixweft-themes](https://github.com/phonedu/Pixweft-themes) |
| Contributing, testing and releases | [Contributing](CONTRIBUTING.md) · [Extending](docs/EXTENDING.md) · [Testing](docs/TESTING.md) · [Releasing](docs/RELEASING.md) |

## Development and contributing

The design principle is “document editing is all commands”: GUI, shortcuts, command palette and future script/CLI/AI consumers share one command surface; document editing already uses the command bus. The core is written in Rust and compiled to WebAssembly; all shells share it.

Requirements: Node.js 22, Rust 1.99.1 (see `rust-toolchain.toml`), `wasm-pack`.

```bash
npm ci
npm run build:web        # wasm-pack -> src/web/pkg (generated, not committed)
npm run serve:web        # local HTTPS server; --http uses 8123 (no Service Worker)
npm run check            # static/docs/privacy/public-face/UI/command/sync/Rust gates
npm run test:ai          # local MCP 30-case offline evaluation (builds pixel-ai)
npm run test:e2e         # builds web, then runs headless browser checks
npm run check:full       # check + test:e2e
npm run check:desktop    # desktop static checks + clippy + unit tests
npm run build:desktop    # Windows NSIS / Linux deb+AppImage
npm run build:android    # Android arm64 self-signed APK (needs signing env + SDK/NDK)
```

No backend or database is required; any HTTPS static host can serve the website test entry/dev Web shell; official products are desktop/Android installers, see [RELEASING.md](docs/RELEASING.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

- Report security vulnerabilities privately through GitHub Security Advisories; see [SECURITY.md](SECURITY.md).
- Do not use real artwork as test samples; use temporary directories or generated fixtures.
- Contributions are welcome in Chinese or English.

## Support

Pixweft is maintained by one person. If it helps you, you can support development via Afdian:

[![Support Pixweft](https://img.shields.io/badge/Afdian-support%20Pixweft-946ce6.svg)](https://afdian.com/a/pixweft)

<p align="center">
  <a href="https://afdian.com/a/pixweft">
    <img src="docs/assets/afdian-qr.png" width="160" alt="Afdian QR code: https://afdian.com/a/pixweft">
  </a>
</p>

Sponsorship does not change the MPL-2.0 license or buy priority on the roadmap.

## License

Mozilla Public License 2.0 (MPL-2.0), see [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 phonedu. Third-party licenses are in [THIRD_PARTY.md](THIRD_PARTY.md); provenance notes are in [PROVENANCE.md](PROVENANCE.md).
