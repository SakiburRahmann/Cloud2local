use crate::pty::PtyManager;
use crate::tools::{execute_tool, ToolContext};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use uuid::Uuid;

pub const DEFAULT_PORT: u16 = 47831;
const MAX_HTTP_BODY: usize = 10 * 1024 * 1024; // 10 MB

const READ_ONLY_TOOLS: &[&str] = &[
    "read_file",
    "list_dir",
    "glob_files",
    "search_files",
    "git_status",
    "git_diff",
    "process_list",
    "pty_read",
    "clipboard_read",
    "screenshot",
    "system_info",
    "web_fetch",
];

const DEFAULT_BLOCKED_PATTERNS: &[&str] = &[
    "rm -rf /",
    "rm -rf ~",
    "mkfs",
    "dd if=/dev/",
    ":(){:|:&};:",
    "shutdown -h",
    "reboot now",
    "chmod -R 777 /",
];

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct StandaloneConfig {
    pub workspace_root: String,
    pub full_access: bool,
    pub permission_mode: String, // "ask" | "auto_safe" | "full_access"
    #[serde(default = "default_port")]
    pub port: u16,
}

fn default_port() -> u16 {
    DEFAULT_PORT
}

#[derive(Debug, Clone, Serialize)]
pub struct StandaloneStatus {
    pub running: bool,
    pub port: u16,
    pub local_url: String,
    pub agent_token: String,
    pub config: StandaloneConfig,
}

#[derive(Clone)]
pub struct StandaloneServer {
    running: Arc<AtomicBool>,
    port: Arc<Mutex<u16>>,
    agent_token: Arc<Mutex<String>>,
    config: Arc<Mutex<StandaloneConfig>>,
    approvals: Arc<Mutex<HashMap<String, oneshot::Sender<bool>>>>,
    pub pty: PtyManager,
}

impl Default for StandaloneServer {
    fn default() -> Self {
        let default_ws = dirs::home_dir()
            .or_else(|| std::env::current_dir().ok())
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| ".".into());
        Self {
            running: Arc::new(AtomicBool::new(false)),
            port: Arc::new(Mutex::new(DEFAULT_PORT)),
            agent_token: Arc::new(Mutex::new(generate_token())),
            config: Arc::new(Mutex::new(StandaloneConfig {
                workspace_root: default_ws,
                full_access: false,
                permission_mode: "auto_safe".into(),
                port: DEFAULT_PORT,
            })),
            approvals: Arc::new(Mutex::new(HashMap::new())),
            pty: PtyManager::default(),
        }
    }
}

fn generate_token() -> String {
    let a = Uuid::new_v4().simple().to_string();
    let b = Uuid::new_v4().simple().to_string();
    format!("dk_{a}{b}")
}

fn ct_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn match_blocked_pattern(tool: &str, args: &Value) -> Option<&'static str> {
    let candidate = match tool {
        "shell_exec" => args.get("command").and_then(|v| v.as_str()),
        "pty_start" => args.get("command").and_then(|v| v.as_str()),
        "pty_write" => args.get("data").and_then(|v| v.as_str()),
        _ => None,
    }?;
    let normalized = candidate
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for pat in DEFAULT_BLOCKED_PATTERNS {
        if normalized.contains(pat) {
            return Some(pat);
        }
    }
    None
}

impl StandaloneServer {
    pub fn status(&self) -> StandaloneStatus {
        let port = *self.port.lock().unwrap_or_else(|e| e.into_inner());
        let token = self.agent_token.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let config = self.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
        StandaloneStatus {
            running: self.running.load(Ordering::SeqCst),
            port,
            local_url: format!("http://127.0.0.1:{port}"),
            agent_token: token,
            config,
        }
    }

    pub fn update_config(&self, cfg: StandaloneConfig) {
        if let Ok(mut guard) = self.config.lock() {
            *guard = cfg;
        }
    }

    pub fn rotate_token(&self) -> String {
        let next = generate_token();
        if let Ok(mut guard) = self.agent_token.lock() {
            *guard = next.clone();
        }
        next
    }

    pub fn resolve_approval(&self, call_id: &str, approve: bool) -> bool {
        if let Ok(mut map) = self.approvals.lock() {
            if let Some(tx) = map.remove(call_id) {
                let _ = tx.send(approve);
                return true;
            }
        }
        false
    }

    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
        self.pty.kill_all();
        if let Ok(mut map) = self.approvals.lock() {
            for (_, tx) in map.drain() {
                let _ = tx.send(false);
            }
        }
    }

    pub async fn start(&self, app: AppHandle, cfg: StandaloneConfig) -> Result<StandaloneStatus, String> {
        self.update_config(cfg.clone());
        if self.running.load(Ordering::SeqCst) {
            return Ok(self.status());
        }

        let desired_port = if cfg.port == 0 { DEFAULT_PORT } else { cfg.port };
        let listener = match TcpListener::bind(("127.0.0.1", desired_port)).await {
            Ok(l) => l,
            Err(_) => TcpListener::bind(("127.0.0.1", 0))
                .await
                .map_err(|e| format!("Failed to start local server: {e}"))?,
        };
        let actual_port = listener
            .local_addr()
            .map_err(|e| format!("Failed reading server port: {e}"))?
            .port();

        if let Ok(mut p) = self.port.lock() {
            *p = actual_port;
        }
        self.running.store(true, Ordering::SeqCst);

        let srv = self.clone();
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            let client = Client::new();
            let _ = app_clone.emit(
                "deskline-log",
                json!({ "level": "ok", "message": format!("Deskline bridge running locally at http://127.0.0.1:{actual_port}") }),
            );
            let _ = app_clone.emit(
                "deskline-server-status",
                json!({ "running": true, "port": actual_port, "local_url": format!("http://127.0.0.1:{actual_port}") }),
            );

            while srv.running.load(Ordering::SeqCst) {
                let accept_res = tokio::time::timeout(Duration::from_millis(500), listener.accept()).await;
                let Ok(Ok((stream, _))) = accept_res else {
                    continue;
                };
                if !srv.running.load(Ordering::SeqCst) {
                    break;
                }
                let srv_conn = srv.clone();
                let app_conn = app_clone.clone();
                let client_conn = client.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = handle_connection(stream, srv_conn, app_conn, client_conn).await;
                });
            }

            let _ = app_clone.emit(
                "deskline-server-status",
                json!({ "running": false, "port": actual_port, "local_url": format!("http://127.0.0.1:{actual_port}") }),
            );
            let _ = app_clone.emit(
                "deskline-log",
                json!({ "level": "info", "message": "Deskline bridge stopped." }),
            );
        });

        Ok(self.status())
    }

    async fn execute_with_policy(
        &self,
        app: &AppHandle,
        client: &Client,
        tool: &str,
        args: &Value,
        source: &str,
    ) -> (String, String, bool, Value) {
        let call_id = Uuid::new_v4().simple().to_string()[..12].to_string();

        if let Some(pat) = match_blocked_pattern(tool, args) {
            let msg = format!("Command matched blocked pattern \"{pat}\".");
            let _ = app.emit(
                "deskline-log",
                json!({ "level": "error", "message": format!("Blocked {tool}: {msg}") }),
            );
            return (call_id, "blocked".into(), false, json!({ "error": msg }));
        }

        let cfg = self.config.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let needs_approval = match cfg.permission_mode.as_str() {
            "full_access" => false,
            "ask" => true,
            _ => !READ_ONLY_TOOLS.contains(&tool), // auto_safe
        };

        if needs_approval {
            let (tx, rx) = oneshot::channel::<bool>();
            if let Ok(mut map) = self.approvals.lock() {
                map.insert(call_id.clone(), tx);
            }
            let _ = app.emit(
                "deskline-approval",
                json!({
                    "id": call_id,
                    "tool": tool,
                    "args": args,
                    "source": source,
                }),
            );
            let _ = app.emit(
                "deskline-log",
                json!({ "level": "warn", "message": format!("Waiting for your approval: {tool}") }),
            );

            let approved = tokio::time::timeout(Duration::from_secs(120), rx)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or(false);

            if let Ok(mut map) = self.approvals.lock() {
                map.remove(&call_id);
            }

            if !approved {
                let _ = app.emit("deskline-approval-resolved", json!({ "id": call_id }));
                let _ = app.emit(
                    "deskline-log",
                    json!({ "level": "error", "message": format!("Denied {tool} ({call_id})") }),
                );
                return (
                    call_id,
                    "denied".into(),
                    false,
                    json!({ "error": "Denied by user in Deskline Host." }),
                );
            }
            let _ = app.emit("deskline-approval-resolved", json!({ "id": call_id }));
        }

        let _ = app.emit(
            "deskline-log",
            json!({ "level": "run", "message": format!("Running {tool} ({source})") }),
        );

        let ctx = ToolContext {
            workspace_root: PathBuf::from(&cfg.workspace_root),
            full_access: cfg.full_access,
            pty: self.pty.clone(),
        };

        let (ok, result) = execute_tool(&ctx, tool, args, &call_id, client, "", "", "").await;
        let _ = app.emit(
            "deskline-log",
            json!({
                "level": if ok { "ok" } else { "error" },
                "message": format!("Finished {tool} ({})", if ok { "ok" } else { "error" })
            }),
        );
        (
            call_id,
            if ok { "completed" } else { "error" }.into(),
            ok,
            result,
        )
    }
}

async fn read_http_request(stream: &mut TcpStream) -> Option<(String, String, HashMap<String, String>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        let n = tokio::time::timeout(Duration::from_secs(15), stream.read(&mut tmp))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    }

    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.split("\r\n");
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_uppercase();
    let raw_target = parts.next()?;
    let path = raw_target.split('?').next().unwrap_or("/").to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_len = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0)
        .min(MAX_HTTP_BODY);

    let mut body = buf[header_end..].to_vec();
    while body.len() < content_len {
        let n = tokio::time::timeout(Duration::from_secs(30), stream.read(&mut tmp))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);

    Some((method, path, headers, body))
}

async fn send_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Headers: Authorization, Content-Type, Accept\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await
}

async fn send_json(stream: &mut TcpStream, status: u16, reason: &str, value: &Value) -> std::io::Result<()> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    send_response(stream, status, reason, "application/json; charset=utf-8", &body).await
}

fn extract_bearer(headers: &HashMap<String, String>) -> Option<&str> {
    let val = headers.get("authorization")?;
    let trimmed = val.trim();
    if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
        let tok = trimmed[7..].trim();
        if !tok.is_empty() {
            return Some(tok);
        }
    }
    None
}

async fn handle_connection(
    mut stream: TcpStream,
    srv: StandaloneServer,
    app: AppHandle,
    client: Client,
) -> std::io::Result<()> {
    let Some((method, path, headers, body)) = read_http_request(&mut stream).await else {
        return Ok(());
    };

    if method == "OPTIONS" {
        return send_response(&mut stream, 204, "No Content", "text/plain", &[]).await;
    }

    if method == "GET" && (path == "/" || path == "/health" || path == "/api/health") {
        return send_json(
            &mut stream,
            200,
            "OK",
            &json!({
                "ok": true,
                "name": "Deskline Desktop Host",
                "mode": "standalone",
                "version": "2.0.0",
                "toolCount": 21
            }),
        )
        .await;
    }

    if method == "GET" && (path == "/desk" || path == "/api/daemon/desk") {
        let script = desk_helper_script();
        return send_response(&mut stream, 200, "OK", "text/x-shellscript; charset=utf-8", script.as_bytes()).await;
    }

    let is_call_route = method == "POST"
        && (path == "/api/call"
            || (path.starts_with("/api/relay/") && path.ends_with("/call")));
    let is_mcp_route = method == "POST"
        && (path == "/api/mcp"
            || (path.starts_with("/api/relay/") && path.ends_with("/mcp")));

    if !is_call_route && !is_mcp_route {
        return send_json(&mut stream, 404, "Not Found", &json!({ "error": "Not found" })).await;
    }

    // Verify Bearer token
    let expected = srv.agent_token.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let authorized = extract_bearer(&headers)
        .map(|tok| ct_eq(tok, &expected))
        .unwrap_or(false);
    if !authorized {
        if is_mcp_route {
            return send_json(
                &mut stream,
                401,
                "Unauthorized",
                &json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32001, "message": "Unauthorized" } }),
            )
            .await;
        }
        return send_json(
            &mut stream,
            401,
            "Unauthorized",
            &json!({ "error": "Invalid or missing Bearer token." }),
        )
        .await;
    }

    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return send_json(&mut stream, 400, "Bad Request", &json!({ "error": "Invalid JSON body." })).await;
    };

    if is_call_route {
        let tool = payload.get("tool").and_then(|v| v.as_str()).unwrap_or("");
        let args = payload.get("args").cloned().unwrap_or_else(|| json!({}));
        let source = payload.get("source").and_then(|v| v.as_str()).unwrap_or("cloud-agent");
        if tool.is_empty() {
            return send_json(&mut stream, 400, "Bad Request", &json!({ "error": "Missing tool name." })).await;
        }
        let (call_id, status, ok, result) = srv.execute_with_policy(&app, &client, tool, &args, source).await;
        let http_code = if status == "blocked" || status == "denied" { 403 } else { 200 };
        let reason = if http_code == 403 { "Forbidden" } else { "OK" };
        return send_json(
            &mut stream,
            http_code,
            reason,
            &json!({
                "ok": ok,
                "call": {
                    "id": call_id,
                    "tool": tool,
                    "status": status,
                    "result": result
                },
                "result": result
            }),
        )
        .await;
    }

    // MCP JSON-RPC 2.0 handler
    let id = payload.get("id").cloned().unwrap_or(Value::Null);
    let rpc_method = payload.get("method").and_then(|v| v.as_str()).unwrap_or("");

    if rpc_method == "initialize" {
        return send_json(
            &mut stream,
            200,
            "OK",
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "serverInfo": { "name": "deskline-desktop", "version": "2.0.0" },
                    "capabilities": { "tools": {} }
                }
            }),
        )
        .await;
    }

    if rpc_method == "notifications/initialized" || rpc_method.starts_with("notifications/") {
        return send_response(&mut stream, 202, "Accepted", "text/plain", &[]).await;
    }

    if rpc_method == "ping" {
        return send_json(
            &mut stream,
            200,
            "OK",
            &json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        )
        .await;
    }

    if rpc_method == "tools/list" {
        return send_json(
            &mut stream,
            200,
            "OK",
            &json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": tools_list_json() } }),
        )
        .await;
    }

    if rpc_method == "tools/call" {
        let params = payload.get("params").cloned().unwrap_or_else(|| json!({}));
        let tool = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
        let (_call_id, _status, ok, result) = srv.execute_with_policy(&app, &client, tool, &args, "mcp-client").await;
        let text = serde_json::to_string_pretty(&result).unwrap_or_else(|_| result.to_string());
        return send_json(
            &mut stream,
            200,
            "OK",
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "isError": !ok,
                    "content": [{ "type": "text", "text": text }]
                }
            }),
        )
        .await;
    }

    send_json(
        &mut stream,
        200,
        "OK",
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method \"{rpc_method}\" not found.") }
        }),
    )
    .await
}

fn desk_helper_script() -> &'static str {
    r#"#!/usr/bin/env bash
# Deskline Cloud Agent Helper (no dependencies beyond python3)
# Set DESKLINE_URL and DESKLINE_AGENT_TOKEN in your environment.
set -euo pipefail
: "${DESKLINE_URL:?Set DESKLINE_URL}"
: "${DESKLINE_AGENT_TOKEN:?Set DESKLINE_AGENT_TOKEN}"

CMD="${1:-info}"
shift || true

python3 - "$CMD" "$@" <<'PY'
import json, os, sys, urllib.request

url = os.environ["DESKLINE_URL"].rstrip("/")
tok = os.environ["DESKLINE_AGENT_TOKEN"]
cmd = sys.argv[1]
rest = sys.argv[2:]

if cmd == "run":
    tool, args = "shell_exec", {"command": " ".join(rest)}
elif cmd == "read":
    tool, args = "read_file", {"path": rest[0]}
elif cmd == "ls":
    tool, args = "list_dir", {"path": rest[0] if rest else "."}
elif cmd == "search":
    tool, args = "search_files", {"query": rest[0], "path": rest[1] if len(rest) > 1 else "."}
elif cmd == "write":
    tool, args = "write_file", {"path": rest[0], "content": sys.stdin.read()}
elif cmd == "rm":
    tool, args = "delete_file", {"path": rest[0]}
elif cmd == "mv":
    tool, args = "move_file", {"path": rest[0], "destination": rest[1]}
elif cmd == "info":
    tool, args = "system_info", {}
else:
    sys.stderr.write("Usage: desk {info|ls|read|write|mv|rm|search|run} [args]\n")
    sys.exit(1)

req = urllib.request.Request(
    f"{url}/api/call",
    data=json.dumps({"tool": tool, "args": args, "source": "desk-cli"}).encode("utf-8"),
    headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json", "User-Agent": "Deskline-CLI/2.0"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=120) as res:
    payload = json.loads(res.read().decode("utf-8"))
    print(json.dumps(payload, indent=2))
PY
"#
}

fn tools_list_json() -> Value {
    json!([
        {
            "name": "shell_exec",
            "description": "Execute a shell command on the user local machine inside the active workspace directory.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "Shell command to execute." },
                    "cwd": { "type": "string", "description": "Optional working directory." },
                    "timeoutMs": { "type": "number", "description": "Optional timeout in ms (default 60000)." }
                },
                "required": ["command"]
            }
        },
        {
            "name": "pty_start",
            "description": "Start a persistent interactive terminal session on the desktop host.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "Optional initial command." },
                    "cwd": { "type": "string", "description": "Optional working directory." }
                }
            }
        },
        {
            "name": "pty_write",
            "description": "Send stdin input or keystrokes to an active PTY session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ptyId": { "type": "string", "description": "PTY session ID." },
                    "data": { "type": "string", "description": "Text/keystrokes to send." }
                },
                "required": ["ptyId", "data"]
            }
        },
        {
            "name": "pty_read",
            "description": "Read buffered output from an active PTY session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "ptyId": { "type": "string", "description": "PTY session ID." },
                    "clear": { "type": "boolean", "description": "Clear buffer after reading." }
                },
                "required": ["ptyId"]
            }
        },
        {
            "name": "pty_kill",
            "description": "Terminate an active PTY session.",
            "inputSchema": {
                "type": "object",
                "properties": { "ptyId": { "type": "string", "description": "PTY session ID." } },
                "required": ["ptyId"]
            }
        },
        {
            "name": "read_file",
            "description": "Read text contents from a file on the local machine.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "File path." },
                    "startLine": { "type": "number", "description": "Optional 1-indexed start line." },
                    "endLine": { "type": "number", "description": "Optional 1-indexed end line." }
                },
                "required": ["path"]
            }
        },
        {
            "name": "write_file",
            "description": "Create or overwrite a file on the local machine.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Target file path." },
                    "content": { "type": "string", "description": "File contents." }
                },
                "required": ["path", "content"]
            }
        },
        {
            "name": "edit_file",
            "description": "Replace an exact text match inside an existing local file.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Target file path." },
                    "oldText": { "type": "string", "description": "Existing text to replace." },
                    "newText": { "type": "string", "description": "Replacement text." }
                },
                "required": ["path", "oldText", "newText"]
            }
        },
        {
            "name": "multi_edit",
            "description": "Apply multiple exact text replacements atomically in a single file.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Target file path." },
                    "edits": { "type": "array", "description": "Array of { oldText, newText } edits." }
                },
                "required": ["path", "edits"]
            }
        },
        {
            "name": "move_file",
            "description": "Move or rename a file or directory.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Source path." },
                    "destination": { "type": "string", "description": "Destination path." }
                },
                "required": ["path", "destination"]
            }
        },
        {
            "name": "delete_file",
            "description": "Delete a single file from the workspace.",
            "inputSchema": {
                "type": "object",
                "properties": { "path": { "type": "string", "description": "File path." } },
                "required": ["path"]
            }
        },
        {
            "name": "list_dir",
            "description": "List files and subdirectories in a directory.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Directory path (default .)." },
                    "recursive": { "type": "boolean", "description": "Walk nested directories." }
                }
            }
        },
        {
            "name": "glob_files",
            "description": "Find files matching a glob pattern (e.g. **/*.ts, *.rs).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Glob pattern." },
                    "path": { "type": "string", "description": "Optional directory." },
                    "maxResults": { "type": "number", "description": "Max results (default 200)." }
                },
                "required": ["pattern"]
            }
        },
        {
            "name": "search_files",
            "description": "Text search across files with optional filename glob filter.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search text." },
                    "path": { "type": "string", "description": "Optional directory." },
                    "filePattern": { "type": "string", "description": "Optional filename glob (e.g. *.rs)." },
                    "caseSensitive": { "type": "boolean", "description": "Case-sensitive search." },
                    "maxResults": { "type": "number", "description": "Max matches (default 100)." }
                },
                "required": ["query"]
            }
        },
        { "name": "git_status", "description": "Inspect git branch and status.", "inputSchema": { "type": "object", "properties": {} } },
        { "name": "git_diff", "description": "Summarize unstaged git changes.", "inputSchema": { "type": "object", "properties": {} } },
        { "name": "process_list", "description": "List active OS processes sorted by memory usage.", "inputSchema": { "type": "object", "properties": {} } },
        {
            "name": "process_kill",
            "description": "Terminate a running process by numeric PID.",
            "inputSchema": {
                "type": "object",
                "properties": { "pid": { "type": "number", "description": "PID to kill." } },
                "required": ["pid"]
            }
        },
        { "name": "clipboard_read", "description": "Read plain text from clipboard.", "inputSchema": { "type": "object", "properties": {} } },
        {
            "name": "clipboard_write",
            "description": "Write plain text to clipboard.",
            "inputSchema": {
                "type": "object",
                "properties": { "content": { "type": "string", "description": "Text to copy." } },
                "required": ["content"]
            }
        },
        {
            "name": "open_app",
            "description": "Open a URL, file, or application using the OS default handler.",
            "inputSchema": {
                "type": "object",
                "properties": { "target": { "type": "string", "description": "URL, path, or app name." } },
                "required": ["target"]
            }
        },
        { "name": "screenshot", "description": "Capture screen as a JPEG base64 image.", "inputSchema": { "type": "object", "properties": {} } },
        { "name": "system_info", "description": "Inspect OS, CPU/RAM, workspace root, and git branch.", "inputSchema": { "type": "object", "properties": {} } },
        {
            "name": "web_fetch",
            "description": "Fetch a URL via HTTP GET from the local computer.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "HTTP/HTTPS URL." },
                    "maxChars": { "type": "number", "description": "Max chars (default 100000)." }
                },
                "required": ["url"]
            }
        }
    ])
}
