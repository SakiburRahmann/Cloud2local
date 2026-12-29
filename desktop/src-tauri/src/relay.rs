use crate::pty::PtyManager;
use crate::tools::{execute_tool, ToolContext};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use sysinfo::System;
use tauri::{AppHandle, Emitter};

pub const DEFAULT_RELAY_URL: &str = "https://deskline-relay.deskline-sakib.workers.dev";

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
    running: Arc<AtomicBool>,
    active_relay: Arc<Mutex<Option<(String, String, String)>>>, // (relay_url, session_id, host_token)
    pub pty: PtyManager,
}

impl RelayController {
    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
        self.pty.kill_all();
        // Best-effort instant revoke on the relay so the old Agent Token dies immediately
        if let Some((relay_url, session_id, host_token)) = self
            .active_relay
            .lock()
            .ok()
            .and_then(|mut g| g.take())
        {
            tauri::async_runtime::spawn(async move {
                let client = Client::builder()
                    .timeout(Duration::from_secs(5))
                    .build()
                    .unwrap_or_default();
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
        let client = Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?;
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
        let client = Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?;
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
        let client = Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| e.to_string())?;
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

        let client = Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;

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
        if self.is_running() {
            return;
        }
        self.running.store(true, Ordering::SeqCst);

        let running = Arc::clone(&self.running);
        let pty = self.pty.clone();
        let relay_url = cfg.relay_url.trim_end_matches('/').to_string();
        if let Ok(mut g) = self.active_relay.lock() {
            *g = Some((relay_url.clone(), cfg.session_id.clone(), cfg.host_token.clone()));
        }
        let active_relay_arc = Arc::clone(&self.active_relay);

        tauri::async_runtime::spawn(async move {
            let client = Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .unwrap_or_default();

            let ctx = ToolContext {
                workspace_root: PathBuf::from(&cfg.workspace_root),
                full_access: cfg.full_access,
                pty,
            };

            let hb_url = format!("{relay_url}/api/relay/{}/heartbeat", cfg.session_id);
            let hostname = System::host_name().unwrap_or_else(|| "local-host".into());
            let hb_payload = json!({
                "transport": "desktop",
                "hostname": hostname,
                "platform": format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH),
                "workspaceRoot": cfg.workspace_root,
                "fullAccess": cfg.full_access,
                "nodeVersion": "Tauri v2 Native (Rust)",
                "gitBranch": ctx.git_branch()
            });

            match client
                .post(&hb_url)
                .bearer_auth(&cfg.host_token)
                .json(&hb_payload)
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    let _ = app.emit("deskline-status", json!({ "connected": true }));
                    let _ = app.emit(
                        "deskline-relay-online",
                        json!({
                            "connected": true,
                            "relay_url": relay_url,
                            "session_id": cfg.session_id
                        }),
                    );
                    let _ = app.emit(
                        "deskline-log",
                        json!({ "level": "ok", "message": format!("Online via Cloudflare Relay: {relay_url} (session {})", cfg.session_id) }),
                    );
                }
                Ok(resp) => {
                    let status = resp.status();
                    let msg = if status.as_u16() == 401 || status.as_u16() == 403 {
                        format!("Authentication failed (HTTP {status}). Check Session ID and Host Token.")
                    } else if status.as_u16() == 404 {
                        "Relay endpoint not found (HTTP 404).".to_string()
                    } else if status.as_u16() == 410 {
                        "Session has been revoked.".to_string()
                    } else {
                        format!("Relay returned HTTP {status}.")
                    };
                    let _ = app.emit("deskline-log", json!({ "level": "error", "message": msg }));
                    running.store(false, Ordering::SeqCst);
                    if let Ok(mut g) = active_relay_arc.lock() {
                        *g = None;
                    }
                    let _ = app.emit("deskline-status", json!({ "connected": false }));
                    return;
                }
                Err(err) => {
                    let _ = app.emit(
                        "deskline-log",
                        json!({ "level": "error", "message": format!("Could not reach relay: {err}") }),
                    );
                    running.store(false, Ordering::SeqCst);
                    if let Ok(mut g) = active_relay_arc.lock() {
                        *g = None;
                    }
                    let _ = app.emit("deskline-status", json!({ "connected": false }));
                    return;
                }
            }

            // Independent background heartbeat so slow commands never mark the host offline
            let hb_running = Arc::clone(&running);
            let hb_client = client.clone();
            let hb_app = app.clone();
            let hb_token = cfg.host_token.clone();
            let hb_url_bg = hb_url.clone();
            let hb_ctx = ctx.clone();
            let hb_workspace = cfg.workspace_root.clone();
            let hb_full_access = cfg.full_access;
            let hb_task = tauri::async_runtime::spawn(async move {
                while hb_running.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_secs(8)).await;
                    if !hb_running.load(Ordering::SeqCst) {
                        break;
                    }
                    let hostname = System::host_name().unwrap_or_else(|| "local-host".into());
                    let hb_res = hb_client
                        .post(&hb_url_bg)
                        .bearer_auth(&hb_token)
                        .json(&json!({
                            "transport": "desktop",
                            "hostname": hostname,
                            "platform": format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH),
                            "workspaceRoot": hb_workspace,
                            "fullAccess": hb_full_access,
                            "nodeVersion": "Tauri v2 Native (Rust)",
                            "gitBranch": hb_ctx.git_branch()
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

            while running.load(Ordering::SeqCst) {
                let poll_url = format!("{relay_url}/api/relay/{}/poll", cfg.session_id);
                if let Ok(resp) = client
                    .get(&poll_url)
                    .bearer_auth(&cfg.host_token)
                    .send()
                    .await
                {
                    if resp.status().as_u16() == 410 {
                        let _ = app.emit(
                            "deskline-log",
                            json!({ "level": "error", "message": "Kill Switch triggered." }),
                        );
                        running.store(false, Ordering::SeqCst);
                        break;
                    }
                    if resp.status().is_success() {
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

                            if let Some(calls) = body.get("calls").and_then(|v| v.as_array()) {
                                for call in calls {
                                    let call_id = call.get("id").and_then(|v| v.as_str()).unwrap_or("");
                                    let tool = call.get("tool").and_then(|v| v.as_str()).unwrap_or("");
                                    let args = call.get("args").cloned().unwrap_or_else(|| json!({}));

                                    let _ = app.emit(
                                        "deskline-log",
                                        json!({ "level": "run", "message": format!("Running {tool} ({call_id})") }),
                                    );

                                    let (ok, result) = execute_tool(
                                        &ctx,
                                        tool,
                                        &args,
                                        call_id,
                                        &client,
                                        &relay_url,
                                        &cfg.session_id,
                                        &cfg.host_token,
                                    )
                                    .await;

                                    let res_url = format!("{relay_url}/api/relay/{}/result", cfg.session_id);
                                    let _ = client
                                        .post(&res_url)
                                        .bearer_auth(&cfg.host_token)
                                        .json(&json!({ "callId": call_id, "ok": ok, "result": result }))
                                        .send()
                                        .await;

                                    let _ = app.emit(
                                        "deskline-log",
                                        json!({
                                            "level": if ok { "ok" } else { "error" },
                                            "message": format!("Finished {tool} ({})", if ok { "ok" } else { "error" })
                                        }),
                                    );
                                }
                            }
                        }
                    }
                }

                tokio::time::sleep(Duration::from_millis(650)).await;
            }

            hb_task.abort();
            ctx.pty.kill_all();
            if let Ok(mut g) = active_relay_arc.lock() {
                *g = None;
            }
            for rid in seen_approvals {
                let _ = app.emit("deskline-approval-resolved", json!({ "id": rid }));
            }
            let _ = app.emit("deskline-status", json!({ "connected": false }));
        });
    }
}
