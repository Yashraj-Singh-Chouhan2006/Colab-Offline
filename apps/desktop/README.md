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
  - built-in functions/classes with signatures for all 10 languages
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
  - If something else already owns port 4000, the desktop API quietly steps
    aside and uses that server instead.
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
