<div align="center">

<img src="docs/assets/social-preview.png" alt="Dotweave: cross-device pixel art and frame-by-frame animation editor" width="100%">

# Dotweave

**A cross-device pixel art and frame-by-frame animation editor**

[![License](https://img.shields.io/badge/license-MPL--2.0-3b82f6.svg)](LICENSE)
[![Release](https://img.shields.io/badge/release-v0.1.10-56a8ff.svg)](https://github.com/phonedu/Dotweave/releases)
[![Rust + WASM](https://img.shields.io/badge/Rust-WASM-orange.svg)](https://www.rust-lang.org/)
[![Platforms](https://img.shields.io/badge/platforms-Web%20%7C%20Windows%20%7C%20Linux%20%7C%20macOS%20%7C%20Android-555.svg)](https://github.com/phonedu/Dotweave/releases)

Local first. No account, no backend, no telemetry. The core is written in Rust and compiled to WebAssembly, so the same `.pxproj` project can be edited in Web/PWA, the Windows/Linux desktop app, and the Android app.

[简体中文](README.md) · [Download latest](https://github.com/phonedu/Dotweave/releases/latest) · [User guide](docs/USER-GUIDE.md) · [Features](docs/FEATURES.md) · [FAQ](docs/FAQ.md) · [Support](#support)

</div>

## Preview

<p align="center">
  <img src="docs/assets/demo.gif" alt="Dotweave drawing and frame animation demo" width="720">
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

## Highlights

- **Pixel drawing**: pencil, eraser, fill, eyedropper, hollow line/rectangle/ellipse, symmetry, pixel grid and reference images.
- **Selection and transforms**: rectangle/ellipse/lasso/magic wand, move/nudge, flip/rotate/scale, crop, in-app clipboard.
- **Layers and animation**: layer groups, six blend modes, linked cels, multi-frame timeline, per-frame duration, tags and playback direction, onion skin, FPS preview.
- **Colors and themes**: HSV/RGB/HEX/Alpha, palette and `.gpl` import/export, fixed system/dark/light themes plus removable high-contrast/custom themes and the [theme repository](https://github.com/phonedu/Dotweave-themes), workspace background.
- **Import and export**: lossless `.pxproj`, PNG, GIF, APNG, sprite sheet PNG+JSON, ZIP backup of all projects, and read-only `.aseprite` import from Settings (new project + loss report).
- **Cross-device**: Web/PWA, Windows NSIS, Linux deb/AppImage, macOS Apple Silicon DMG and Android arm64 APK share one Rust/WASM core.
- **Local first**: autosave, recovery snapshots, conflict copies; optional current-project Gitee sync, off by default.

Out of scope: accounts/cloud backend, real-time collaboration, non-pixel painting, indexed color, layer styles, tilemaps, PSD/Tiled, and `.aseprite` write-back. See [docs/LIMITS.md](docs/LIMITS.md) for the full boundary.

## Download and install

Get installers, `SHA256SUMS` and three-part release notes from [GitHub Releases](https://github.com/phonedu/Dotweave/releases/latest). The links below are fixed `releases/latest/download/<file>` URLs; releases publish one stable-named asset per platform, without versioned duplicate copies.

| Platform | Download | Requirements / first launch |
|---|---|---|
| Windows 10/11 x64 | [`Dotweave-windows-x64-setup.exe`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-windows-x64-setup.exe) | Unsigned; per-user install (no admin); WebView2 bootstrapper embedded |
| macOS 11+ Apple Silicon | [`Dotweave-macos-arm64.dmg`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-macos-arm64.dmg) | Apple Silicon only; ad-hoc signed, not notarized; Gatekeeper prompt on first launch |
| Linux x64 | [`Dotweave-linux-x64.deb`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-linux-x64.deb) / [`Dotweave-linux-x64.AppImage`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-linux-x64.AppImage) | Unsigned; needs WebKitGTK 4.1 and GTK3 |
| Android 7.0+ arm64 | [`Dotweave-android-arm64.apk`](https://github.com/phonedu/Dotweave/releases/latest/download/Dotweave-android-arm64.apk) | Self-signed APK (v2); sideload, no store package |
| Web/PWA | Self-hosted static site | See Development below; offline/PWA needs HTTPS or localhost |

### Windows

- Run `Dotweave-windows-x64-setup.exe`; it installs for the current user without administrator rights.
- The installer is unsigned. SmartScreen may say “Windows protected your PC”; choose **More info → Run anyway**. Windows 11 Smart App Control may block unsigned apps without a per-app exception; turn Smart App Control off temporarily if needed.
- If WebView2 is missing, the installer runs Microsoft’s WebView2 bootstrapper (needs network); for offline installation, install WebView2 Runtime first.

### macOS

- Only Apple Silicon is supported (M series, macOS 11+). Intel/x86_64 and universal builds are not provided.
- Download `Dotweave-macos-arm64.dmg`, open it, and drag `Dotweave.app` into Applications.
- The app is ad-hoc signed and not notarized. On first launch, if macOS blocks it: macOS 15+ open **System Settings → Privacy & Security → Open Anyway**; older macOS right-click the app and choose **Open**. If still blocked, run `xattr -dr com.apple.quarantine /Applications/Dotweave.app` in Terminal and try again (usually once per user; may reappear after an update or re-download).
- No Mac App Store package and no in-app auto-update; update by downloading a newer DMG and replacing `/Applications/Dotweave.app`.

### Linux

- `.deb`: `sudo apt install ./Dotweave-linux-x64.deb`. Requires `libwebkit2gtk-4.1-0` and GTK3 (provided by Ubuntu 22.04/24.04 repositories).
- `.AppImage`: `chmod +x Dotweave-linux-x64.AppImage`, then run it. It also needs system `libwebkit2gtk-4.1-0`; if FUSE is unavailable, install `libfuse2` or run with `--appimage-extract-and-run`.

### Android

- Install `Dotweave-android-arm64.apk`. You may need to allow “Install unknown apps” for the file manager or browser first.
- Self-signed with a local keystore (APK Signature Scheme v2). Not distributed through app stores; no in-app auto-update. Upgrades must use an APK signed with the same key.
- Android saves through the system document picker (SAF truncating write, not POSIX atomic replace); a failed save may leave a partial file, so keep the previous export as backup.
- Uninstalling the app or clearing app data removes local projects and snapshots; export `.pxproj` backups first. The system WebView must remain available (the editor works offline).

### iPad / iPhone

- Use the Web/PWA build: open the self-hosted site in Safari and choose **Add to Home Screen**. Desktop and browser project libraries are separate; migrate with `.pxproj` export/import.

### Data reminders

- Projects live only on this device (IndexedDB in the browser, desktop WebView or Android WebView). Before uninstalling, clearing site/app data or switching devices, export `.pxproj` files or use the all-projects ZIP backup.
- Browser PWA, desktop app and Android APK do not share local project libraries, themes/preferences or sync credentials; export `.pxproj` from the old shell and import it into the new one.

## Data and format

- **`.pxproj`**: ZIP container, public format frozen at `schemaVersion = 10`; layers, frames, cels, tags, palette, background, author fields and unknown resources round-trip losslessly. See [docs/FORMAT.md](docs/FORMAT.md).
- **Local data**: autosave writes to each shell’s own IndexedDB; clearing site/app data or uninstalling removes that shell’s local records. See [docs/DATA-AND-SYNC.md](docs/DATA-AND-SYNC.md).
- **Backup**: the complete cross-device/cross-shell backup is an exported `.pxproj`; PNG/GIF/APNG/sprite sheets are deliverables only and cannot restore layers or frames.

## Documentation

Most detailed guides are currently in Chinese; this README summarizes installation and core usage for English readers.

| Topic | Start here |
|---|---|
| Getting started, concepts and FAQ | [User guide](docs/USER-GUIDE.md) · [Features](docs/FEATURES.md) · [FAQ](docs/FAQ.md) |
| Data, backup, cross-device and recovery | [Data and sync](docs/DATA-AND-SYNC.md) · [Recovery](docs/RECOVERY.md) · [Limits](docs/LIMITS.md) |
| Architecture, format and UI system | [Architecture](docs/ARCHITECTURE.md) · [Format](docs/FORMAT.md) · [UI system](docs/UI-SYSTEM.md) |
| Theme repository | [Dotweave-themes](https://github.com/phonedu/Dotweave-themes) |
| Contributing, testing and releases | [Contributing](CONTRIBUTING.md) · [Extending](docs/EXTENDING.md) · [Testing](docs/TESTING.md) · [Releasing](docs/RELEASING.md) |

## Development and contributing

The design principle is “document editing is all commands”: GUI, shortcuts, command palette and future script/CLI/AI consumers share one command surface; document editing already uses the command bus.

Requirements: Node.js 22, Rust 1.99.1 (see `rust-toolchain.toml`), `wasm-pack`.

```bash
npm ci
npm run build:web        # wasm-pack -> src/web/pkg (generated, not committed)
npm run serve:web        # local HTTPS server; --http uses 8123 (no Service Worker)
npm run check            # static/docs/privacy/public-face/UI/command/sync/Rust gates
npm run test:e2e         # builds web, then 104 headless browser checks
npm run check:full       # check + test:e2e
npm run check:desktop    # desktop static checks + clippy + unit tests
npm run build:desktop    # Windows NSIS / Linux deb+AppImage
npm run build:android    # Android arm64 self-signed APK (needs signing env + SDK/NDK)
```

No backend or database is required; any HTTPS static host can serve Web/PWA. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development environment and commit conventions.

- Report security vulnerabilities privately through GitHub Security Advisories; see [SECURITY.md](SECURITY.md).
- Do not use real artwork as test samples; use temporary directories or generated fixtures.
- Contributions are welcome in Chinese or English.

## Support

Dotweave is maintained by one person. If it helps you, you can support development via Afdian:

[![Support Dotweave](https://img.shields.io/badge/Afdian-support%20Dotweave-946ce6.svg)](https://afdian.com/a/dotweave)

<p align="center">
  <a href="https://afdian.com/a/dotweave">
    <img src="docs/assets/afdian-qr.png" width="160" alt="Afdian QR code: https://afdian.com/a/dotweave">
  </a>
</p>

Sponsorship does not change the MPL-2.0 license or buy priority on the roadmap.

## License

Mozilla Public License 2.0 (MPL-2.0), see [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 phonedu. Third-party licenses are in [THIRD_PARTY.md](THIRD_PARTY.md); provenance notes are in [PROVENANCE.md](PROVENANCE.md).

Historical versions v0.1.0–v0.1.9 were released under Apache License 2.0; existing copies retain that license. New versions and `main` use MPL-2.0 from this change onward.
