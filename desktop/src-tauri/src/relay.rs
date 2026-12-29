use crate::pty::PtyManager;
use crate::tools::{execute_tool, ToolContext};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use sysinfo::System;
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ConnectionConfig {
    pub relay_url: String,
    pub session_id: String,
    pub host_token: String,
    pub workspace_root: String,
    pub full_access: bool,
}

#[derive(Clone, Default)]
pub struct RelayController {
    running: Arc<AtomicBool>,
    pub pty: PtyManager,
}

impl RelayController {
    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
        self.pty.kill_all();
    }

    pub fn start(&self, app: AppHandle, cfg: ConnectionConfig) {
        if self.is_running() {
            return;
        }
        self.running.store(true, Ordering::SeqCst);

        let running = Arc::clone(&self.running);
        let pty = self.pty.clone();
        let relay_url = cfg.relay_url.trim_end_matches('/').to_string();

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

            // Verify connection with an initial heartbeat before claiming Connected
            let _ = app.emit(
                "deskline-log",
                json!({ "level": "info", "message": format!("Connecting to {relay_url} ({})...", cfg.session_id) }),
            );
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
                        "deskline-log",
                        json!({ "level": "ok", "message": format!("Connected to {relay_url} ({})", cfg.session_id) }),
                    );
                }
                Ok(resp) => {
                    let status = resp.status();
                    let msg = if status.as_u16() == 401 || status.as_u16() == 403 {
                        format!("Authentication failed (HTTP {status}). Check Session ID and Host Token.")
                    } else if status.as_u16() == 404 {
                        format!("Relay endpoint not found (HTTP 404). Make sure your Relay URL is running.")
                    } else if status.as_u16() == 410 {
                        "Session has been revoked.".to_string()
                    } else {
                        format!("Relay returned HTTP {status}.")
                    };
                    let _ = app.emit("deskline-log", json!({ "level": "error", "message": msg }));
                    running.store(false, Ordering::SeqCst);
                    let _ = app.emit("deskline-status", json!({ "connected": false }));
                    return;
                }
                Err(err) => {
                    let _ = app.emit(
                        "deskline-log",
                        json!({ "level": "error", "message": format!("Could not reach relay: {err}") }),
                    );
                    running.store(false, Ordering::SeqCst);
                    let _ = app.emit("deskline-status", json!({ "connected": false }));
                    return;
                }
            }

            // Keep heartbeats alive independently so long shell commands don't mark the host offline
            let hb_running = Arc::clone(&running);
            let hb_client = client.clone();
            let hb_app = app.clone();
            let hb_token = cfg.host_token.clone();
            let hb_url_bg = hb_url.clone();
            let hb_ctx = ctx.clone();
            let hb_workspace = cfg.workspace_root.clone();
            let hb_full_access = cfg.full_access;
            let hb_task = tauri::async_runtime::spawn(async move {
                let mut consecutive_errors = 0u32;
                while hb_running.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_secs(7)).await;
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
                    match hb_res {
                        Ok(resp) if resp.status().is_success() => {
                            consecutive_errors = 0;
                        }
                        Ok(resp) if resp.status().as_u16() == 410 || resp.status().as_u16() == 401 || resp.status().as_u16() == 403 => {
                            let _ = hb_app.emit(
                                "deskline-log",
                                json!({ "level": "error", "message": "Session revoked or unauthorized. Disconnected." }),
                            );
                            hb_running.store(false, Ordering::SeqCst);
                            break;
                        }
                        Ok(resp) => {
                            consecutive_errors += 1;
                            if consecutive_errors == 1 || consecutive_errors % 5 == 0 {
                                let _ = hb_app.emit(
                                    "deskline-log",
                                    json!({ "level": "warn", "message": format!("Heartbeat warning (HTTP {}). Retrying...", resp.status()) }),
                                );
                            }
                        }
                        Err(err) => {
                            consecutive_errors += 1;
                            if consecutive_errors == 1 || consecutive_errors % 5 == 0 {
                                let _ = hb_app.emit(
                                    "deskline-log",
                                    json!({ "level": "warn", "message": format!("Heartbeat lost ({err}). Retrying...") }),
                                );
                            }
                        }
                    }
                }
            });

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
                            json!({ "level": "error", "message": "Kill Switch triggered from console." }),
                        );
                        running.store(false, Ordering::SeqCst);
                        break;
                    }
                    if resp.status().is_success() {
                        if let Ok(body) = resp.json::<Value>().await {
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

                tokio::time::sleep(Duration::from_millis(600)).await;
            }

            hb_task.abort();
            ctx.pty.kill_all();
            let _ = app.emit("deskline-status", json!({ "connected": false }));
        });
    }
}
