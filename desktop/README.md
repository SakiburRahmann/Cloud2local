# Deskline Desktop Host (Tauri v2 + Rust)

Native desktop host giving cloud coding agents (Z.ai / GLM, Manus, Devin, Remote MCP clients, or any HTTP/curl agent) full local machine capability through your Deskline relay.

## Capabilities Included

- **Streaming Shell (`shell_exec`)** — runs commands on macOS, Windows, or Linux and streams `stdout` / `stderr` chunks live back to the Deskline console.
- **Persistent Interactive PTY (`pty_start`, `pty_write`, `pty_read`, `pty_kill`)** — powered by `portable-pty` so dev servers, REPLs, and interactive CLIs stay alive across tool calls.
- **Filesystem & Diffs** — `read_file`, `write_file`, `edit_file`, `move_file`, `delete_file`, `list_dir`, `search_files`.
- **Git Integration** — `git_status`, `git_diff`.
- **Process Control** — `process_list`, `process_kill` (via `sysinfo`).
- **Desktop Automation** — `clipboard_read`, `clipboard_write`, `open_app`, `screenshot`, `system_info`.
- **One-Click Deep Link** — handles `deskline://pair?url=...&session=...&token=...`.

## One-Command Auto-Setup (Installs Missing Prerequisites Automatically)

- **Windows (PowerShell)**:
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\setup.ps1
  ```
  Pass `-Build` to compile the `.msi` / `.exe` installer instead of launching dev mode.
- **macOS / Linux**:
  ```bash
  chmod +x ./setup.sh && ./setup.sh
  ```
  Pass `--build` to compile `.dmg` / `.AppImage` / `.deb`.

These scripts automatically check for and install missing dependencies (Node.js, Rust/`cargo`, Visual Studio C++ Build Tools & WebView2 on Windows, Xcode CLI tools on macOS, WebKitGTK dev libraries on Linux), run `npm install`, generate default app icons if missing, and launch Deskline Host.

## Manual Prerequisites

1. **Node.js 18+**
2. **Rust toolchain** (`https://rustup.rs`)
3. Platform build tools:
   - **macOS**: `xcode-select --install`
   - **Windows**: Microsoft C++ Build Tools + WebView2
   - **Linux (Debian/Ubuntu)**: `sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev libxcb1-dev libxrandr2-dev`

## Build & Run

```bash
npm install
npm run dev     # Launches Deskline Host desktop window
npm run build   # Produces native installer (.dmg / .msi / .AppImage / .deb)
```

## Pairing

1. Open your Deskline web console -> **Desktop App** tab.
2. Copy the Relay URL, Session ID, and Host Token (or click **Open in Deskline Desktop**).
3. Choose your workspace directory (or check **Enable Full Computer Access** for system-wide access like local Claude Code / Codex).
4. Click **Connect Host**.
