use crate::pty::PtyManager;
use crate::tools::{execute_tool, ToolContext};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use sysinfo::System;
use tauri::{AppHandle, Emitter};
use tokio::sync::Semaphore;

pub const DEFAULT_RELAY_URL: &str = "https://deskline-relay.deskline-sakib.workers.dev";
const HOST_USER_AGENT: &str = "Deskline-Host/2.2";
const MAX_CONCURRENT_TOOLS: usize = 6;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ConnectionConfig {
    pub relay_url: String,
    pub session_id: String,
    pub host_token: String,
    pub workspace_root: String,
    pub full_access: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct AutoRelaySession {
    pub relay_url: String,
    pub session_id: String,
    pub pairing_code: String,
    pub agent_token: String,
    pub permission_mode: String,
}

#[derive(Clone, Default)]
pub struct RelayController {
    active_flag: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    active_relay: Arc<Mutex<Option<(String, String, String)>>>, // (relay_url, session_id, host_token)
    pub pty: PtyManager,
}

fn build_client(timeout_secs: u64) -> Client {
    Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(HOST_USER_AGENT)
        .tcp_keepalive(Duration::from_secs(15))
        .build()
        .unwrap_or_default()
}

async fn post_result_with_retry(
    client: &Client,
    res_url: &str,
    host_token: &str,
    payload: &Value,
    app: &AppHandle,
    tool: &str,
    call_id: &str,
) {
    let delays_ms = [300u64, 800, 1800, 3500];
    for (attempt, delay_ms) in delays_ms.iter().enumerate() {
        match client
            .post(res_url)
            .bearer_auth(host_token)
            .json(payload)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => return,
            Ok(resp) => {
                let code = resp.status().as_u16();
                if code == 404 || code == 410 || code == 401 || code == 403 {
                    let _ = app.emit(
                        "deskline-log",
                        json!({
                            "level": "error",
                            "message": format!("Result rejected for {tool} ({call_id}): HTTP {code}")
                        }),
                    );
                    return;
                }
                if attempt + 1 == delays_ms.len() {
                    let _ = app.emit(
                        "deskline-log",
                        json!({
                            "level": "error",
                            "message": format!("Failed posting result for {tool} ({call_id}): HTTP {code}")
                        }),
                    );
                    return;
                }
            }
            Err(err) => {
                if attempt + 1 == delays_ms.len() {
                    let _ = app.emit(
                        "deskline-log",
                        json!({
                            "level": "error",
                            "message": format!("Network error posting result for {tool} ({call_id}): {err}")
                        }),
                    );
                    return;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(*delay_ms)).await;
    }
}

impl RelayController {
    pub fn is_running(&self) -> bool {
        self.active_flag
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .map(|f| f.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    pub fn stop(&self) {
        if let Ok(mut g) = self.active_flag.lock() {
            if let Some(flag) = g.take() {
                flag.store(false, Ordering::SeqCst);
            }
        }
        self.pty.kill_all();
        // Best-effort instant revoke on the relay so the old Agent Token dies immediately
        if let Some((relay_url, session_id, host_token)) = self
            .active_relay
            .lock()
            .ok()
            .and_then(|mut g| g.take())
        {
            tauri::async_runtime::spawn(async move {
                let client = build_client(5);
                let url = format!("{relay_url}/api/relay/{session_id}");
                let _ = client
                    .patch(url)
                    .bearer_auth(host_token)
                    .json(&json!({ "revoked": true }))
                    .send()
                    .await;
            });
        }
    }

    pub async fn approve_call(&self, call_id: &str, approve: bool) -> Result<(), String> {
        let (relay_url, session_id, host_token) = self
            .active_relay
            .lock()
            .map_err(|_| "Relay lock poisoned".to_string())?
            .clone()
            .ok_or("Relay is not connected.")?;
        let client = build_client(10);
        let url = format!("{relay_url}/api/relay/{session_id}/approve");
        let resp = client
            .post(url)
            .bearer_auth(host_token)
            .json(&json!({ "callId": call_id, "approve": approve }))
            .send()
            .await
            .map_err(|e| format!("Failed sending approval: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Relay returned HTTP {}", resp.status()));
        }
        Ok(())
    }

    pub async fn rotate_agent_token(&self) -> Result<String, String> {
        let (relay_url, session_id, host_token) = self
            .active_relay
            .lock()
            .map_err(|_| "Relay lock poisoned".to_string())?
            .clone()
            .ok_or("Relay is not connected.")?;
        let client = build_client(10);
        let url = format!("{relay_url}/api/relay/{session_id}");
        let resp = client
            .patch(url)
            .bearer_auth(host_token)
            .json(&json!({ "rotateAgentToken": true }))
            .send()
            .await
            .map_err(|e| format!("Failed rotating token: {e}"))?;
        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("Invalid relay response: {e}"))?;
        body.get("session")
            .and_then(|s| s.get("agentToken"))
            .and_then(|t| t.as_str())
            .map(|s| s.to_string())
            .ok_or("Relay did not return a new agentToken.".into())
    }

    pub async fn update_permission_mode(&self, mode: &str) -> Result<(), String> {
        let (relay_url, session_id, host_token) = self
            .active_relay
            .lock()
            .map_err(|_| "Relay lock poisoned".to_string())?
            .clone()
            .ok_or("Relay is not connected.")?;
        let client = build_client(10);
        let url = format!("{relay_url}/api/relay/{session_id}");
        let _ = client
            .patch(url)
            .bearer_auth(host_token)
            .json(&json!({ "permissionMode": mode }))
            .send()
            .await
            .map_err(|e| format!("Failed updating permission mode: {e}"))?;
        Ok(())
    }

    /// Creates a brand-new session on the permanent Cloudflare relay and connects immediately.
    pub async fn start_auto_relay(
        &self,
        app: AppHandle,
        relay_url: Option<String>,
        workspace_root: String,
        full_access: bool,
        permission_mode: String,
    ) -> Result<AutoRelaySession, String> {
        self.stop();

        let base = relay_url
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_RELAY_URL.to_string())
            .trim_end_matches('/')
            .to_string();

        let client = build_client(15);
        let hostname = System::host_name().unwrap_or_else(|| "Deskline Host".into());
        let create_url = format!("{base}/api/relay/sessions");
        let _ = app.emit(
            "deskline-log",
            json!({ "level": "info", "message": format!("Creating live session on {base}...") }),
        );

        let resp = client
            .post(&create_url)
            .json(&json!({
                "name": hostname,
                "permissionMode": permission_mode
            }))
            .send()
            .await
            .map_err(|e| format!("Could not reach relay {base}: {e}"))?;

        if !resp.status().is_success() {
            return Err(format!("Relay returned HTTP {} when creating session.", resp.status()));
        }

        let body: Value = resp
            .json()
            .await
            .map_err(|e| format!("Invalid session response from relay: {e}"))?;

        let session_id = body
            .get("session")
            .and_then(|s| s.get("id"))
            .and_then(|v| v.as_str())
            .ok_or("Missing session id from relay.")?
            .to_string();
        let pairing_code = body
            .get("session")
            .and_then(|s| s.get("pairingCode"))
            .and_then(|v| v.as_str())
            .unwrap_or("DESK")
            .to_string();
        let host_token = body
            .get("hostToken")
            .and_then(|v| v.as_str())
            .ok_or("Missing hostToken from relay.")?
            .to_string();
        let agent_token = body
            .get("agentToken")
            .and_then(|v| v.as_str())
            .ok_or("Missing agentToken from relay.")?
            .to_string();

        self.start(
            app,
            ConnectionConfig {
                relay_url: base.clone(),
                session_id: session_id.clone(),
                host_token,
                workspace_root,
                full_access,
            },
        );

        Ok(AutoRelaySession {
            relay_url: base,
            session_id,
            pairing_code,
            agent_token,
            permission_mode,
        })
    }

    pub fn start(&self, app: AppHandle, cfg: ConnectionConfig) {
        // Cancel any previous session cleanly using its own independent flag
        if let Ok(mut g) = self.active_flag.lock() {
            if let Some(prev) = g.take() {
                prev.store(false, Ordering::SeqCst);
            }
        }
        let running = Arc::new(AtomicBool::new(true));
        if let Ok(mut g) = self.active_flag.lock() {
            *g = Some(Arc::clone(&running));
        }

        let pty = self.pty.clone();
        let relay_url = cfg.relay_url.trim_end_matches('/').to_string();
        let session_id = cfg.session_id.clone();
        if let Ok(mut g) = self.active_relay.lock() {
            *g = Some((relay_url.clone(), session_id.clone(), cfg.host_token.clone()));
        }
        let active_relay_arc = Arc::clone(&self.active_relay);
        let active_flag_arc = Arc::clone(&self.active_flag);

        tauri::async_runtime::spawn(async move {
            let hb_client = build_client(10);
            let poll_client = build_client(35);
            let tool_client = build_client(30);
            let tool_slots = Arc::new(Semaphore::new(MAX_CONCURRENT_TOOLS));

            let ctx = ToolContext {
                workspace_root: PathBuf::from(&cfg.workspace_root),
                full_access: cfg.full_access,
                pty,
            };

            let hb_url = format!("{relay_url}/api/relay/{session_id}/heartbeat");
            let hostname = System::host_name().unwrap_or_else(|| "local-host".into());
            let initial_ctx = ctx.clone();
            let cached_branch = tokio::task::spawn_blocking(move || initial_ctx.git_branch())
                .await
                .unwrap_or(None);

            let hb_payload = json!({
                "transport": "desktop",
                "hostname": hostname,
                "platform": format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH),
                "workspaceRoot": cfg.workspace_root,
                "fullAccess": cfg.full_access,
                "nodeVersion": "Tauri v2 Native (Rust)",
                "gitBranch": cached_branch
            });

            // Retry initial heartbeat on transient errors before marking connection failed
            let mut connected = false;
            let mut last_err = String::new();
            for attempt in 0..3 {
                match hb_client
                    .post(&hb_url)
                    .bearer_auth(&cfg.host_token)
                    .json(&hb_payload)
                    .send()
                    .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        connected = true;
                        break;
                    }
                    Ok(resp) => {
                        let status = resp.status();
                        let code = status.as_u16();
                        if code == 401 || code == 403 || code == 404 || code == 410 {
                            last_err = if code == 401 || code == 403 {
                                format!("Authentication failed (HTTP {status}). Check Session ID and Host Token.")
                            } else if code == 404 {
                                "Relay endpoint not found (HTTP 404).".to_string()
                            } else {
                                "Session has been revoked.".to_string()
                            };
                            break;
                        }
                        last_err = format!("Relay returned HTTP {status}.");
                    }
                    Err(err) => {
                        last_err = format!("Could not reach relay: {err}");
                    }
                }
                if attempt < 2 {
                    tokio::time::sleep(Duration::from_millis(700)).await;
                }
            }

            if !connected {
                let _ = app.emit("deskline-log", json!({ "level": "error", "message": last_err }));
                running.store(false, Ordering::SeqCst);
                if let Ok(mut g) = active_relay_arc.lock() {
                    if g.as_ref().map(|(_, s, _)| s == &session_id).unwrap_or(false) {
                        *g = None;
                    }
                }
                let _ = app.emit("deskline-status", json!({ "connected": false }));
                return;
            }

            let _ = app.emit("deskline-status", json!({ "connected": true }));
            let _ = app.emit(
                "deskline-relay-online",
                json!({
                    "connected": true,
                    "relay_url": relay_url,
                    "session_id": session_id
                }),
            );
            let _ = app.emit(
                "deskline-log",
                json!({
                    "level": "ok",
                    "message": format!("Online via Cloudflare Relay: {relay_url} (session {session_id})")
                }),
            );

            // Independent background heartbeat every 5s (well under 45s relay TTL)
            // Caches gitBranch for 30s and runs git inside spawn_blocking so nothing stalls.
            let hb_running = Arc::clone(&running);
            let hb_app = app.clone();
            let hb_token = cfg.host_token.clone();
            let hb_url_bg = hb_url.clone();
            let hb_ctx = ctx.clone();
            let hb_workspace = cfg.workspace_root.clone();
            let hb_full_access = cfg.full_access;
            let hb_hostname = hostname.clone();
            let hb_task = tauri::async_runtime::spawn(async move {
                let mut branch = cached_branch;
                let mut last_branch_refresh = Instant::now();
                while hb_running.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_secs(20)).await;
                    if !hb_running.load(Ordering::SeqCst) {
                        break;
                    }
                    if last_branch_refresh.elapsed() >= Duration::from_secs(30) {
                        let ctx_b = hb_ctx.clone();
                        if let Ok(b) = tokio::task::spawn_blocking(move || ctx_b.git_branch()).await {
                            branch = b;
                        }
                        last_branch_refresh = Instant::now();
                    }
                    let hb_res = hb_client
                        .post(&hb_url_bg)
                        .bearer_auth(&hb_token)
                        .json(&json!({
                            "transport": "desktop",
                            "hostname": hb_hostname,
                            "platform": format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH),
                            "workspaceRoot": hb_workspace,
                            "fullAccess": hb_full_access,
                            "nodeVersion": "Tauri v2 Native (Rust)",
                            "gitBranch": branch
                        }))
                        .send()
                        .await;
                    if let Ok(resp) = hb_res {
                        let code = resp.status().as_u16();
                        if code == 410 || code == 401 || code == 403 {
                            let _ = hb_app.emit(
                                "deskline-log",
                                json!({ "level": "error", "message": "Session revoked or unauthorized. Disconnected." }),
                            );
                            hb_running.store(false, Ordering::SeqCst);
                            break;
                        }
                    }
                }
            });

            let mut seen_approvals: HashSet<String> = HashSet::new();
            let mut consecutive_poll_errors: u32 = 0;

            while running.load(Ordering::SeqCst) {
                let poll_url = format!("{relay_url}/api/relay/{session_id}/poll?wait=25000");
                let mut sleep_ms = 100u64;

                match poll_client
                    .get(&poll_url)
                    .bearer_auth(&cfg.host_token)
                    .send()
                    .await
                {
                    Ok(resp) => {
                        let code = resp.status().as_u16();
                        if code == 410 || code == 401 || code == 403 {
                            let _ = app.emit(
                                "deskline-log",
                                json!({
                                    "level": "error",
                                    "message": if code == 410 {
                                        "Kill Switch triggered."
                                    } else {
                                        "Relay poll unauthorized. Disconnected."
                                    }
                                }),
                            );
                            running.store(false, Ordering::SeqCst);
                            break;
                        }
                        if resp.status().is_success() {
                            consecutive_poll_errors = 0;
                            if let Ok(body) = resp.json::<Value>().await {
                                // Surface any pending approvals directly in the desktop UI
                                if let Some(pending) = body.get("pendingApprovals").and_then(|v| v.as_array()) {
                                    let current_ids: HashSet<String> = pending
                                        .iter()
                                        .filter_map(|p| p.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
                                        .collect();
                                    for p in pending {
                                        if let Some(pid) = p.get("id").and_then(|v| v.as_str()) {
                                            if seen_approvals.insert(pid.to_string()) {
                                                let _ = app.emit(
                                                    "deskline-approval",
                                                    json!({
                                                        "id": pid,
                                                        "tool": p.get("tool").and_then(|v| v.as_str()).unwrap_or(""),
                                                        "args": p.get("args").cloned().unwrap_or_else(|| json!({})),
                                                        "source": p.get("source").and_then(|v| v.as_str()).unwrap_or("cloud-agent"),
                                                        "via": "relay"
                                                    }),
                                                );
                                            }
                                        }
                                    }
                                    let resolved: Vec<String> = seen_approvals
                                        .difference(&current_ids)
                                        .cloned()
                                        .collect();
                                    for rid in resolved {
                                        seen_approvals.remove(&rid);
                                        let _ = app.emit("deskline-approval-resolved", json!({ "id": rid }));
                                    }
                                }

                                // Spawn each claimed tool call concurrently so a slow/hung command NEVER freezes the poll loop
                                if let Some(calls) = body.get("calls").and_then(|v| v.as_array()) {
                                    for call in calls {
                                        let call_id = call.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                        let tool = call.get("tool").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                        let args = call.get("args").cloned().unwrap_or_else(|| json!({}));
                                        if call_id.is_empty() || tool.is_empty() {
                                            continue;
                                        }

                                        let t_ctx = ctx.clone();
                                        let t_client = tool_client.clone();
                                        let t_relay_url = relay_url.clone();
                                        let t_session_id = session_id.clone();
                                        let t_host_token = cfg.host_token.clone();
                                        let t_app = app.clone();
                                        let t_slots = Arc::clone(&tool_slots);

                                        tauri::async_runtime::spawn(async move {
                                            let _permit = match t_slots.acquire_owned().await {
                                                Ok(p) => p,
                                                Err(_) => return,
                                            };

                                            let _ = t_app.emit(
                                                "deskline-log",
                                                json!({ "level": "run", "message": format!("Running {tool} ({call_id})") }),
                                            );

                                            let (ok, result) = execute_tool(
                                                &t_ctx,
                                                &tool,
                                                &args,
                                                &call_id,
                                                &t_client,
                                                &t_relay_url,
                                                &t_session_id,
                                                &t_host_token,
                                            )
                                            .await;

                                            let res_url = format!("{t_relay_url}/api/relay/{t_session_id}/result");
                                            let payload = json!({ "callId": call_id, "ok": ok, "result": result });
                                            post_result_with_retry(
                                                &t_client,
                                                &res_url,
                                                &t_host_token,
                                                &payload,
                                                &t_app,
                                                &tool,
                                                &call_id,
                                            )
                                            .await;

                                            let _ = t_app.emit(
                                                "deskline-log",
                                                json!({
                                                    "level": if ok { "ok" } else { "error" },
                                                    "message": format!("Finished {tool} ({})", if ok { "ok" } else { "error" })
                                                }),
                                            );
                                        });
                                    }
                                }
                            }
                        } else {
                            consecutive_poll_errors = consecutive_poll_errors.saturating_add(1);
                            if consecutive_poll_errors == 1 || consecutive_poll_errors % 10 == 0 {
                                let _ = app.emit(
                                    "deskline-log",
                                    json!({ "level": "error", "message": format!("Relay poll HTTP {code} (retrying...)") }),
                                );
                            }
                            sleep_ms = (650 * (1u64 << consecutive_poll_errors.min(3))).min(5000);
                        }
                    }
                    Err(err) => {
                        consecutive_poll_errors = consecutive_poll_errors.saturating_add(1);
                        if consecutive_poll_errors == 1 || consecutive_poll_errors % 10 == 0 {
                            let _ = app.emit(
                                "deskline-log",
                                json!({ "level": "error", "message": format!("Relay poll error: {err} (retrying...)") }),
                            );
                        }
                        sleep_ms = (650 * (1u64 << consecutive_poll_errors.min(3))).min(5000);
                    }
                }

                tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
            }

            hb_task.abort();
            ctx.pty.kill_all();
            if let Ok(mut g) = active_relay_arc.lock() {
                if g.as_ref().map(|(_, s, _)| s == &session_id).unwrap_or(false) {
                    *g = None;
                }
            }
            if let Ok(mut g) = active_flag_arc.lock() {
                if g.as_ref().map(|f| Arc::ptr_eq(f, &running)).unwrap_or(false) {
                    *g = None;
                }
            }
            for rid in seen_approvals {
                let _ = app.emit("deskline-approval-resolved", json!({ "id": rid }));
            }
            let _ = app.emit("deskline-status", json!({ "connected": false }));
        });
    }
}
