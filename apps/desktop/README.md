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
- The full IDE runs offline: **17 built-in themes** (13 dark + 4 light, plus
  themes imported from marketplace VSIX files), 11 languages (including Go),
  tabs, explorer with native Windows File Explorer dialogs for New File / New
  Folder / Open Folder, typing presence, LAN/WebRTC pairing and BroadcastChannel
  sync. Fresh installs start with an empty workspace; legacy demo files are
  removed once on upgrade.
- **Extensions marketplace + runtime host:** Discover feeds (Featured, Popular,
  Recently updated, Recommended) + live Open VSX search with category, sort and
  compatibility filters. Real extension details include publisher, downloads,
  ratings, changelog (from the VSIX/Open VSX file endpoint), README screenshots,
  repository, license and dependencies. Actual VSIX download/validation up to
  200 MB; recursive missing-dependency installation; version cache check on
  update; an Installed tab with enable/disable, Check updates + Update,
  uninstall, version info and runtime status; VSIX IndexedDB cache for offline
  reinstall; local `.vsix` install; Offline Pack fallback. Compatibility and
  engine/dependency checks are real (VS Code shim targets 1.85.0). A built-in
  browser extension host (CJS + ESM loader + VS Code API shim) activates
  extension JS: commands appear in the Command Palette, completion providers feed
  IntelliSense, document formatters power Format Document,
  configuration/`workspace.fs` work through the local API, a virtual workspace
  `fs` (sync + promises) and `child_process` `exec`/`execFile`/`spawn`
  shell-outs to installed local CLIs are supported, and errors show as a runtime
  status per extension. Node-only/native language servers and webviews are not
  available and fail gracefully. Prettier is handled by the bundled engine and
  reads workspace `.prettierrc*` / `prettier.config.js` and supports Format on
  Save.
- **Explorer tree + icons + installed extension logos:** VS Code-style
  collapsible project tree with nested folders/files, colored file-type icons,
  native Windows File Explorer dialogs for New File / New Folder / Open Folder,
  and placeholder rows for large ignored folders (`node_modules`, `dist`,
  `.venv`, Python venvs). Installed extensions appear with their real logos in a
  sidebar section and the left Activity Bar rail (including icons extracted from
  local `.vsix` files). The Colab Offline logo is used for the header mark,
  favicon, PWA manifest and Windows `.ico`.
- **Collaboration invites:** QR code for invite links and tunnel URLs, invite
  revoke (DELETE `/api/v1/collab/invites/:code`), 15-minute TTL and per-IP rate
  limiting (30 mutating / 240 read requests per minute).
- **Cross-city collaboration:** built-in internet tunnel (pinned cloudflared
  **2026.12.2**, SHA-256 `6957105a...530a7264` verified on download and before
  every run) with public-exposure warning, plus LAN/WebRTC pairing, invite
  links/QR and a shared relay server option.
- **Code signing:** `build.ps1` signs `OfflineMesh.exe` and the installer with
  `signtool` using a local self-signed dev certificate
  (`.cache/codesign/offlinemesh-dev.pfx`, generated once) by default. For a
  real trusted build set `OFFLINEMESH_SIGN_PFX` + `OFFLINEMESH_SIGN_PASSWORD`.
  Note: a self-signed certificate still shows "Unknown publisher" on other
  machines until trusted or replaced by a trusted Authenticode certificate.
- **Local API security:** `/health` returns `instanceId` + per-instance
  `apiToken` only to trusted origins (`https://offlinemesh.local` / localhost
  dev). Mutating endpoints (terminal exec, workspace writes, git, tunnel
  start/stop, collab proxy) require `X-OfflineMesh-Token`; the desktop UI only
  enables disk/terminal features after verifying the backend mode + instanceId.
- **Real files on disk:** the workspace is mirrored to
  `%USERPROFILE%\OfflineMesh` through the local API:
  - New File, New Folder, Create `.env`, Python environment templates, rename,
    delete and debounced editor autosave all create/modify/remove real files and
    folders (the explorer lists disk folders too, and the status bar shows
    `Disk: OfflineMesh`)
  - files created with the terminal (`touch`, `env`, `mkdir`, shell
    redirections) are imported into the explorer automatically
  - existing disk files are loaded on startup; files that were only in
    IndexedDB are written out as real files
  - endpoints: `GET /api/v1/workspace/files`, `POST /api/v1/workspace/file/create`,
    `/file/write`, `/file/rename`, `/file/delete`, `/folder/create`
- VS Code-style IntelliSense in the editor:
  - built-in functions/classes with signatures for all 11 languages
    (e.g. `print`, `len`, `printf`, `std::sort`, `System.out.println`, `puts`,
    `listOf`, `Scaffold`, `JSON.stringify`…)
  - snippets that expand with the cursor in the right place
  - dot-triggered member suggestions (`list.` → `append`, `push`, `add`…)
  - local functions/classes/variables parsed from the current file, with
    signatures, plus `.env` keys and language keywords/types
  - `Ctrl+Space` opens suggestions explicitly; typing shows them automatically.
- A real, streaming terminal backed by an in-process local API on
  `http://localhost:4000` (replaces the Fastify dev server):
  - PowerShell commands stream stdout/stderr live as they run, with a **Stop**
    button that kills the running process
  - command suggestions appear above the prompt (Tab accepts, ↑/↓ navigates,
    Esc dismisses) and history works with ↑/↓
  - `run` (or `F5`) compiles & runs the active file for
    `.py .js .ts .tsx .c .cpp .java .kt .kts .rb .dart`
  - `toolchains` (or `GET /api/v1/terminal/toolchains`) reports which
    compilers/runtimes are installed and prints the exact `winget` install
    command for any missing one
  - `POST /api/v1/terminal/run-file` compiles then runs: `gcc`/`g++` (C/C++),
    `javac`+`java` (Java), `kotlinc`+`java` (Kotlin), `ruby`, `dart run`,
    `node` (JS/TS with native type stripping or `tsx`), `python`
  - `cd` navigates anywhere on the machine (`cd C:\Users\you\Projects`,
    `cd ~`, `cd ..`, `/d` drive switches); the prompt tracks the real path
  - `POST /api/v1/terminal/exec` supports `"stream": true` (NDJSON events), 120 s
    timeout, and materializes in-browser IDE files into a temp sandbox only when
    a referenced file is not on disk
  - If something else already owns port 4000, the desktop API binds the next
    free fallback port (4100-4120) and passes it to the UI as `?apiPort=…`; the
    frontend still verifies `mode === "desktop"` plus `instanceId` from
    `/health` before enabling disk/terminal features, so a foreign process is
    never treated as OfflineMesh. New File / New Folder / Open Folder use native
    Windows File Explorer dialogs owned by the main window.
- Missing toolchain install commands (run in any terminal):
  `winget install --id BrechtSanders.WinLibs.MCF.UCRT -e` (GCC/G++),
  `winget install --id RubyInstallerTeam.Ruby.3.4 -e` (Ruby), and Kotlin
  compiler from <https://kotlinlang.org/docs/command-line.html> (extract to
  `%LOCALAPPDATA%\Programs\kotlin` or add `bin` to PATH).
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

- Terminal commands start in `%USERPROFILE%\OfflineMesh` (created automatically)
  and can `cd` to any directory on the machine. The explorer mirrors that folder
  on real disk; in-browser IDE files are only materialized into
  `%TEMP%\offlinemesh-ide-sandbox` when a command references a file that is not
  on disk (e.g. the web-only dev server).
- The remote Hocuspocus sync server and full Fastify API are not bundled; LAN
  peer collaboration and the local terminal work out of the box. To test the
  remote server flow, start the repository's API/sync services separately.
