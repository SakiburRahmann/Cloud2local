# Deskline Desktop Host (Standalone Tauri v2 + Rust)

Standalone native desktop app that gives cloud coding agents (Z.ai / GLM, Manus, Devin, Claude MCP, or any HTTP/curl agent) direct access to a folder on your computer — **no separate website or relay hosting required**.

## How It Works (3 Clicks)

1. Launch **Deskline Host**.
2. Pick the folder the AI can use (and choose a safety mode: **Auto-approve reads**, **Ask every action**, or **Full access**).
3. Click **Start & Go Online (1 Click)**.
   - Starts the built-in local server at `http://127.0.0.1:47831`.
   - Opens a verified public HTTPS link (instant SSH tunnel via Pinggy with zero download, ~2-3s, automatic fallback to Cloudflare Quick Tunnel if needed) and verifies `/health` returns `200 OK` JSON before unlocking **Copy**.
   - Use **Local Only** if you only need tools running directly on your own laptop.
4. Click **Copy** and paste the generated prompt / MCP config into your AI. Click **Stop** anytime to shut everything down immediately.

## Built-in Endpoints

- `GET /health` — status check (`200 OK`)
- `POST /api/call` — execute any of the 21 tools (Bearer token required)
- `POST /api/mcp` — Streamable HTTP JSON-RPC 2.0 MCP server (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`)
- `GET /desk` — ready-to-use `desk` bash/python helper script

## Capabilities Included (21 Tools)

- **Shell (`shell_exec`)** — runs commands with concurrent stdout/stderr reading and timeout enforcement.
- **Persistent Interactive PTY (`pty_start`, `pty_write`, `pty_read`, `pty_kill`)** — powered by `portable-pty` with blocked-pattern protection.
- **Filesystem & Diffs** — `read_file`, `write_file`, `edit_file`, `move_file`, `delete_file`, `list_dir`, `search_files` (with symlink/traversal protection).
- **Git Integration** — `git_status`, `git_diff`.
- **Process Control** — `process_list` (sorted by memory), `process_kill`.
- **Desktop Automation** — `clipboard_read`, `clipboard_write`, `open_app`, `screenshot` (JPEG base64), `system_info`.

An optional collapsed **Advanced: External Relay** section is also kept for connecting to a hosted Deskline relay URL if desired.

## Build & Run

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

```bash
# macOS / Linux
chmod +x ./setup.sh && ./setup.sh
```

Or manually:

```bash
npm install
npm run dev     # Launches Deskline Host desktop window
npm run build   # Produces native installer (.dmg / .msi / .AppImage / .deb)
```
