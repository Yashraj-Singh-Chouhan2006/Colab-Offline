# OfflineMesh Desktop (Windows `.exe`)

A lightweight native Windows shell around the OfflineMesh web IDE. It embeds the
built React app in **Microsoft Edge WebView2** (no Electron, ~40 KB shell) and
ships a real Windows installer built with **Inno Setup 6**.

## What you get

- `OfflineMesh.exe` — portable app (run directly from `build/app/` or the portable ZIP).
- `OfflineMesh-Setup-0.1.0.exe` — per-user installer (no admin prompt) with Start
  Menu / Desktop shortcuts, uninstaller, and an automatic WebView2 Runtime check
  (bundles the 2 MB Microsoft bootstrapper in case it is missing).
- Offline workspaces persist across restarts via IndexedDB under a fixed secure
  origin (`https://offlinemesh.local`).
- The full IDE runs offline: 7 themes, 10 languages, tabs, explorer with
  rename/delete, typing presence, LAN/WebRTC pairing and BroadcastChannel sync.
- An in-process local terminal API on `http://localhost:4000` replaces the
  Fastify dev server for the demo terminal:
  - `GET /health`
  - `POST /api/v1/terminal/run-file` (`.py`, `.js`, `.ts`, `.rb`, `.java`, `.dart`)
  - `POST /api/v1/terminal/exec` (PowerShell, 30 s timeout, materializes
    in-browser IDE files into a temp sandbox when referenced by a command)
  - If something else already owns port 4000, the desktop API quietly steps
    aside and uses that server instead.
- External links open in the default browser. `F12` / `Ctrl+Shift+I` toggles
  WebView2 DevTools, `Ctrl+0`/`Ctrl+`+`/`Ctrl+-` controls zoom.

## Build

Requirements: Windows 10/11 x64, Node + pnpm, and Inno Setup 6
(`winget install --id JRSoftware.InnoSetup -e --scope user`). The build script
also downloads and caches the WebView2 SDK + bootstrapper in `.cache/`.

```powershell
# From the repository root (builds the web app, desktop shell, portable ZIP and installer)
pnpm desktop:build

# Faster rebuild when apps/web/dist is already fresh
powershell -NoProfile -ExecutionPolicy Bypass -File apps/desktop/build.ps1 -SkipWebBuild

# Portable app only, skip the installer
powershell -NoProfile -ExecutionPolicy Bypass -File apps/desktop/build.ps1 -SkipInstaller
```

Outputs (`apps/desktop/release/`):

| File | Purpose |
| --- | --- |
| `OfflineMesh-Setup-0.1.0.exe` | Inno Setup installer (recommended) |
| `OfflineMesh-Portable-0.1.0.zip` | Unzip and run `OfflineMesh.exe` anywhere |
| `apps/desktop/build/app/OfflineMesh.exe` | Unpacked portable app |

## Install / run

Double-click `apps/desktop/release/OfflineMesh-Setup-0.1.0.exe`. It installs to
`%LOCALAPPDATA%\Programs\OfflineMesh` for the current user. Silent install:

```powershell
Start-Process apps\desktop\release\OfflineMesh-Setup-0.1.0.exe `
  -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/CURRENTUSER' -Wait
```

The app requires the Microsoft Edge WebView2 Runtime, which is preinstalled on
Windows 11 and most Windows 10 machines; the installer runs Microsoft's
bootstrapper automatically when it is absent.

## Files

- `OfflineMesh.Desktop/Program.cs` — entry point, starts the local API.
- `OfflineMesh.Desktop/MainForm.cs` — WebView2 host, virtual host mapping, external-link and shortcut handling.
- `OfflineMesh.Desktop/LocalApiServer.cs` — loopback terminal API and process runner.
- `installer/OfflineMesh.iss` — Inno Setup 6 script.
- `scripts/make-icon.ps1` — regenerates `assets/offlinemesh.ico`.
- `build.ps1` — end-to-end build pipeline.

## Notes

- Terminal commands run in `%USERPROFILE%\OfflineMesh` (created automatically).
  In-browser IDE files are materialized into `%TEMP%\offlinemesh-ide-sandbox`
  when a command references them by filename/path.
- The remote Hocuspocus sync server and full Fastify API are not bundled; LAN
  peer collaboration and the local terminal work out of the box. To test the
  remote server flow, start the repository's API/sync services separately.
