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

            let _ = app.emit(
                "deskline-log",
                json!({ "level": "info", "message": format!("Connected to {relay_url} ({})", cfg.session_id) }),
            );

            let mut hb_tick = 0u32;
            while running.load(Ordering::SeqCst) {
                if hb_tick % 12 == 0 {
                    let hostname = System::host_name().unwrap_or_else(|| "local-host".into());
                    let hb_url = format!("{relay_url}/api/relay/{}/heartbeat", cfg.session_id);
                    let hb_res = client
                        .post(&hb_url)
                        .bearer_auth(&cfg.host_token)
                        .json(&json!({
                            "transport": "desktop",
                            "hostname": hostname,
                            "platform": format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH),
                            "workspaceRoot": cfg.workspace_root,
                            "fullAccess": cfg.full_access,
                            "nodeVersion": "Tauri v2 Native (Rust)",
                            "gitBranch": ctx.git_branch()
                        }))
                        .send()
                        .await;
                    if let Ok(resp) = hb_res {
                        if resp.status().as_u16() == 410 || resp.status().as_u16() == 401 {
                            let _ = app.emit(
                                "deskline-log",
                                json!({ "level": "error", "message": "Session revoked or unauthorized. Disconnected." }),
                            );
                            running.store(false, Ordering::SeqCst);
                            break;
                        }
                    }
                }
                hb_tick = hb_tick.wrapping_add(1);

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

                tokio::time::sleep(Duration::from_millis(600)).await;
            }

            let _ = app.emit("deskline-status", json!({ "connected": false }));
        });
    }
}
