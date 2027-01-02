use reqwest::Client;
use serde::Serialize;
use serde_json::json;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
pub struct TunnelStatus {
    pub active: bool,
    pub public_url: Option<String>,
    pub provider: Option<String>,
}

#[derive(Clone, Default)]
pub struct TunnelManager {
    child: Arc<Mutex<Option<Child>>>,
    public_url: Arc<Mutex<Option<String>>>,
    provider: Arc<Mutex<Option<String>>>,
    generation: Arc<AtomicU64>,
}

#[cfg(target_os = "windows")]
fn ensure_tailscale_gui_running(ts_bin: &PathBuf) {
    // On Windows, tailscaled stays in "NoState" until tailscale-ipn.exe (tray app) is running
    let gui_running = {
        let mut cmd = Command::new("tasklist");
        cmd.args(["/FI", "IMAGENAME eq tailscale-ipn.exe", "/NH"]);
        apply_no_window(&mut cmd);
        cmd.output()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase().contains("tailscale-ipn.exe"))
            .unwrap_or(false)
    };
    if !gui_running {
        if let Some(dir) = ts_bin.parent() {
            let gui = dir.join("tailscale-ipn.exe");
            if gui.exists() {
                let _ = Command::new(gui).spawn();
            }
        }
    }
}

async fn read_tailscale_status(ts_bin: &PathBuf) -> Result<serde_json::Value, String> {
    let ts_for_status = ts_bin.clone();
    let status_out = tokio::task::spawn_blocking(move || {
        let mut cmd = Command::new(ts_for_status);
        cmd.args(["status", "--json"]);
        apply_no_window(&mut cmd);
        cmd.output()
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?
    .map_err(|e| format!("Failed running tailscale status: {e}"))?;

    Ok(serde_json::from_slice(&status_out.stdout).unwrap_or_else(|_| json!({})))
}

fn find_tailscale_bin() -> Option<PathBuf> {
    if let Some(p) = find_system_bin("tailscale") {
        return Some(p);
    }
    #[cfg(target_os = "windows")]
    {
        for candidate in [
            r"C:\Program Files\Tailscale\tailscale.exe",
            r"C:\Program Files (x86)\Tailscale\tailscale.exe",
        ] {
            let p = PathBuf::from(candidate);
            if p.exists() {
                return Some(p);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let p = PathBuf::from("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
        if p.exists() {
            return Some(p);
        }
    }
    None
}

async fn download_and_launch_tailscale_installer(app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let base = dirs::data_local_dir()
            .or_else(dirs::home_dir)
            .ok_or("Could not find AppData directory.")?;
        let msi_path = base.join("Deskline").join("bin").join("tailscale-setup-amd64.msi");
        if let Some(parent) = msi_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
        }
        let _ = app.emit(
            "deskline-log",
            json!({ "level": "info", "message": "Tailscale not found. Downloading official Tailscale installer..." }),
        );
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(180))
            .build()
            .map_err(|e| format!("HTTP client error: {e}"))?;
        let resp = client
            .get("https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi")
            .send()
            .await
            .map_err(|e| format!("Download failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Tailscale download failed (HTTP {})", resp.status()));
        }
        let bytes = resp.bytes().await.map_err(|e| format!("Read failed: {e}"))?;
        std::fs::write(&msi_path, &bytes).map_err(|e| format!("Save failed: {e}"))?;

        let _ = app.emit(
            "deskline-log",
            json!({ "level": "info", "message": "Launching Tailscale installer. Accept the Windows prompt to finish setup, then click Tailscale Funnel again." }),
        );
        Command::new("msiexec")
            .args(["/i", &msi_path.to_string_lossy()])
            .spawn()
            .map_err(|e| format!("Failed launching Tailscale installer: {e}"))?;
        return Err("Tailscale installer launched. Finish installing it, then click Tailscale Funnel again.".into());
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        Err("Install Tailscale via: brew install --cask tailscale (or https://tailscale.com/download/mac)".into())
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        Err("Install Tailscale via: curl -fsSL https://tailscale.com/install.sh | sh".into())
    }
}

fn managed_binary_path() -> Option<PathBuf> {
    let base = dirs::data_local_dir().or_else(dirs::home_dir)?;
    #[cfg(target_os = "windows")]
    let path = base.join("Deskline").join("bin").join("cloudflared.exe");
    #[cfg(not(target_os = "windows"))]
    let path = base.join("deskline").join("bin").join("cloudflared");
    Some(path)
}

fn find_system_bin(name: &str) -> Option<PathBuf> {
    let cmd = if cfg!(target_os = "windows") { "where" } else { "which" };
    let out = Command::new(cmd).arg(name).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let first = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()?
        .trim()
        .to_string();
    if first.is_empty() { None } else { Some(PathBuf::from(first)) }
}

fn cloudflared_download_url() -> Result<&'static str, String> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return Ok("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe");
    #[cfg(all(target_os = "windows", target_arch = "x86"))]
    return Ok("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-386.exe");
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return Ok("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64");
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    return Ok("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64");
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    return Err("On macOS Intel, install cloudflared via: brew install cloudflared".into());
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return Err("On macOS Apple Silicon, install cloudflared via: brew install cloudflared".into());
    #[allow(unreachable_code)]
    Err("Automatic cloudflared download is not available for this OS/architecture.".into())
}

async fn ensure_cloudflared(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(sys) = find_system_bin("cloudflared") {
        return Ok(sys);
    }
    let target = managed_binary_path().ok_or("Could not determine local app data directory.")?;
    if target.exists() {
        return Ok(target);
    }

    let url = cloudflared_download_url()?;
    let _ = app.emit(
        "deskline-log",
        json!({ "level": "info", "message": "Downloading Cloudflare Quick Tunnel (one-time, ~53 MB, no account needed)..." }),
    );
    let _ = app.emit(
        "deskline-tunnel",
        json!({ "status": "downloading", "public_url": null, "provider": "cloudflare" }),
    );

    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Failed creating bin directory: {e}"))?;
    }

    let client = Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Failed downloading cloudflared: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Download failed with HTTP {}", resp.status()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed reading downloaded binary: {e}"))?;

    let tmp_path = target.with_extension("download");
    std::fs::write(&tmp_path, &bytes).map_err(|e| format!("Failed saving cloudflared: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o755));
    }
    std::fs::rename(&tmp_path, &target).map_err(|e| format!("Failed finalizing cloudflared binary: {e}"))?;

    let _ = app.emit(
        "deskline-log",
        json!({ "level": "ok", "message": "Cloudflare Tunnel downloaded successfully." }),
    );
    Ok(target)
}

fn extract_https_url_matching(line: &str, allowed_suffixes: &[&str], blocked: &[&str]) -> Option<String> {
    let needle = "https://";
    let mut start = 0;
    while let Some(idx) = line[start..].find(needle) {
        let abs = start + idx;
        let rest = &line[abs..];
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '|' || c == '"' || c == '\'' || c == ')' || c == '>')
            .unwrap_or(rest.len());
        let candidate = rest[..end].trim_end_matches('/').to_lowercase();
        let host = candidate.strip_prefix("https://").unwrap_or("");
        let is_blocked = blocked.iter().any(|b| host.contains(b));
        let is_allowed = allowed_suffixes.iter().any(|s| host.ends_with(s));
        if is_allowed && !is_blocked {
            return Some(candidate);
        }
        start = abs + needle.len();
    }
    None
}

fn extract_pinggy_url(line: &str) -> Option<String> {
    extract_https_url_matching(
        line,
        &[".run.pinggy-free.link", ".free.pinggy.net"],
        &["dashboard.pinggy.io"],
    )
}

fn extract_trycloudflare_url(line: &str) -> Option<String> {
    extract_https_url_matching(
        line,
        &[".trycloudflare.com"],
        &["api.trycloudflare.com"],
    )
}

async fn verify_public_health(url: &str, max_attempts: usize, delay_ms: u64) -> bool {
    let client = Client::builder()
        .timeout(std::time::Duration::from_secs(6))
        .build()
        .unwrap_or_default();
    let health_url = format!("{url}/health");
    for attempt in 0..max_attempts {
        if attempt > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        }
        if let Ok(resp) = client.get(&health_url).send().await {
            if resp.status().is_success() {
                if let Ok(text) = resp.text().await {
                    if text.contains("Deskline") || text.contains("\"ok\":true") || text.contains("\"ok\": true") {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn apply_no_window(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = cmd;
    }
}

impl TunnelManager {
    pub fn status(&self) -> TunnelStatus {
        let active = self
            .child
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some();
        let public_url = self
            .public_url
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let provider = self
            .provider
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        TunnelStatus {
            active,
            public_url,
            provider,
        }
    }

    fn kill_child_only(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        if let Ok(mut url_guard) = self.public_url.lock() {
            *url_guard = None;
        }
        if let Ok(mut prov_guard) = self.provider.lock() {
            *prov_guard = None;
        }
    }

    pub fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let was_tailscale = self
            .provider
            .lock()
            .ok()
            .map(|g| g.as_deref() == Some("tailscale"))
            .unwrap_or(false);
        self.kill_child_only();
        if was_tailscale {
            if let Some(ts) = find_tailscale_bin() {
                let mut cmd = Command::new(ts);
                cmd.args(["funnel", "reset"]);
                apply_no_window(&mut cmd);
                let _ = cmd.output();
            }
        }
    }

    pub async fn start_tailscale_funnel(&self, app: AppHandle, local_port: u16) -> Result<String, String> {
        self.stop();
        let my_gen = self.generation.load(Ordering::SeqCst);

        let ts_bin = match find_tailscale_bin() {
            Some(p) => p,
            None => {
                download_and_launch_tailscale_installer(&app).await?;
                unreachable!()
            }
        };

        let _ = app.emit(
            "deskline-log",
            json!({ "level": "info", "message": "Checking Tailscale status..." }),
        );

        let mut status_json = read_tailscale_status(&ts_bin).await?;
        let mut backend_state = status_json
            .get("BackendState")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        // On Windows after a reboot, tailscaled stays in NoState/Starting until tailscale-ipn.exe starts
        if backend_state == "NoState" || backend_state == "Starting" || backend_state.is_empty() {
            #[cfg(target_os = "windows")]
            ensure_tailscale_gui_running(&ts_bin);

            let _ = app.emit(
                "deskline-log",
                json!({ "level": "info", "message": "Starting Tailscale client and waiting for connection..." }),
            );
            for _ in 0..16 {
                if self.generation.load(Ordering::SeqCst) != my_gen {
                    return Err("Cancelled".into());
                }
                tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                status_json = read_tailscale_status(&ts_bin).await?;
                backend_state = status_json
                    .get("BackendState")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let has_dns = status_json
                    .get("Self")
                    .and_then(|s| s.get("DNSName"))
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                if (backend_state == "Running" && has_dns) || backend_state == "NeedsLogin" || backend_state == "Stopped" {
                    break;
                }
            }
        }

        if backend_state != "Running" {
            let _ = app.emit(
                "deskline-log",
                json!({ "level": "info", "message": "Sign in to Tailscale in your browser window to continue..." }),
            );
            let ts_for_up = ts_bin.clone();
            let up_out = tokio::task::spawn_blocking(move || {
                let mut cmd = Command::new(ts_for_up);
                cmd.args(["up"]);
                apply_no_window(&mut cmd);
                cmd.output()
            })
            .await
            .map_err(|e| format!("Task error: {e}"))?
            .map_err(|e| format!("Failed running tailscale up: {e}"))?;

            if !up_out.status.success() {
                let err_txt = String::from_utf8_lossy(&up_out.stderr).trim().to_string();
                return Err(if err_txt.is_empty() {
                    "Tailscale login did not complete.".into()
                } else {
                    err_txt
                });
            }

            status_json = read_tailscale_status(&ts_bin).await?;
        }

        if self.generation.load(Ordering::SeqCst) != my_gen {
            return Err("Cancelled".into());
        }

        let dns_name = status_json
            .get("Self")
            .and_then(|s| s.get("DNSName"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim_end_matches('.').to_string())
            .filter(|s| !s.is_empty())
            .ok_or("Tailscale is running, but MagicDNS name is missing. Enable MagicDNS + Funnel in your Tailscale admin console.")?;

        let _ = app.emit(
            "deskline-log",
            json!({ "level": "info", "message": format!("Opening Tailscale Funnel for https://{dns_name} -> 127.0.0.1:{local_port}...") }),
        );

        let mut cmd = Command::new(&ts_bin);
        cmd.args(["funnel", "--bg", &local_port.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_no_window(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed running tailscale funnel: {e}"))?;

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let spawn_reader = |stream: Box<dyn std::io::Read + Send>, tx: tokio::sync::mpsc::UnboundedSender<String>| {
            std::thread::spawn(move || {
                for line in BufReader::new(stream).lines().flatten() {
                    let _ = tx.send(line);
                }
            });
        };
        if let Some(s) = stdout {
            spawn_reader(Box::new(s), tx.clone());
        }
        if let Some(s) = stderr {
            spawn_reader(Box::new(s), tx.clone());
        }
        drop(tx);

        // Store child handle so clicking Stop cancels waiting immediately
        if let Ok(mut guard) = self.child.lock() {
            *guard = Some(child);
        }

        let mut opened_enable_url = false;
        let mut output_lines: Vec<String> = Vec::new();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(180);

        loop {
            if self.generation.load(Ordering::SeqCst) != my_gen {
                self.kill_child_only();
                return Err("Cancelled".into());
            }

            let exited = {
                let mut guard = self.child.lock().unwrap_or_else(|e| e.into_inner());
                match guard.as_mut() {
                    Some(c) => match c.try_wait() {
                        Ok(Some(status)) => Some(status.success()),
                        Ok(None) => None,
                        Err(_) => Some(false),
                    },
                    None => return Err("Cancelled".into()),
                }
            };

            while let Ok(line) = rx.try_recv() {
                let trimmed = line.trim().to_string();
                if !trimmed.is_empty() {
                    output_lines.push(trimmed.clone());
                }
                if !opened_enable_url {
                    if let Some(idx) = trimmed.find("https://login.tailscale.com/") {
                        let url_part = trimmed[idx..]
                            .split_whitespace()
                            .next()
                            .unwrap_or("")
                            .to_string();
                        if !url_part.is_empty() {
                            opened_enable_url = true;
                            let _ = app.emit(
                                "deskline-log",
                                json!({
                                    "level": "warn",
                                    "message": format!("Tailscale Funnel needs 1-time approval in your browser: {url_part}")
                                }),
                            );
                            #[cfg(target_os = "windows")]
                            let _ = Command::new("rundll32")
                                .args(["url.dll,FileProtocolHandler", &url_part])
                                .spawn();
                            #[cfg(target_os = "macos")]
                            let _ = Command::new("open").arg(&url_part).spawn();
                            #[cfg(target_os = "linux")]
                            let _ = Command::new("xdg-open").arg(&url_part).spawn();
                        }
                    }
                }
            }

            if let Some(success) = exited {
                if let Ok(mut guard) = self.child.lock() {
                    *guard = None;
                }
                if !success {
                    let msg = output_lines.join(" | ");
                    return Err(if msg.is_empty() {
                        "Tailscale Funnel failed. Make sure Funnel is enabled in your Tailscale account.".into()
                    } else {
                        msg
                    });
                }
                break;
            }

            if tokio::time::Instant::now() >= deadline {
                self.kill_child_only();
                return Err("Timed out waiting for Tailscale Funnel approval. Approve it in your browser, then click Tailscale Funnel again.".into());
            }

            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }

        let public_url = format!("https://{dns_name}");
        let ok = verify_public_health(&public_url, 8, 1500).await;
        if !ok {
            let _ = app.emit(
                "deskline-log",
                json!({ "level": "warn", "message": format!("Tailscale Funnel enabled at {public_url}, waiting for TLS cert warmup...") }),
            );
        } else {
            let _ = app.emit(
                "deskline-log",
                json!({ "level": "ok", "message": format!("Tailscale Funnel live (no Cloudflare limits): {public_url}") }),
            );
        }

        if let Ok(mut g) = self.public_url.lock() {
            *g = Some(public_url.clone());
        }
        if let Ok(mut p) = self.provider.lock() {
            *p = Some("tailscale".into());
        }
        let _ = app.emit(
            "deskline-tunnel",
            json!({ "status": "online", "public_url": public_url, "provider": "tailscale" }),
        );

        Ok(public_url)
    }

    async fn try_pinggy(&self, app: &AppHandle, local_port: u16, my_gen: u64) -> Result<String, String> {
        let ssh_bin = find_system_bin("ssh").ok_or("ssh command not found on this system")?;
        let null_hosts = if cfg!(target_os = "windows") { "NUL" } else { "/dev/null" };

        let _ = app.emit(
            "deskline-log",
            json!({ "level": "info", "message": "Opening instant HTTPS link via SSH tunnel (Pinggy)..." }),
        );

        let mut cmd = Command::new(&ssh_bin);
        cmd.args([
            "-T",
            "-p",
            "443",
            "-o",
            "StrictHostKeyChecking=no",
            "-o",
            &format!("UserKnownHostsFile={null_hosts}"),
            "-o",
            "ServerAliveInterval=30",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ExitOnForwardFailure=yes",
            "-R",
            &format!("0:127.0.0.1:{local_port}"),
            "free.pinggy.io",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        apply_no_window(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed starting ssh tunnel: {e}"))?;

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        if self.generation.load(Ordering::SeqCst) != my_gen {
            let _ = child.kill();
            return Err("Cancelled".into());
        }

        if let Ok(mut guard) = self.child.lock() {
            *guard = Some(child);
        }

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let spawn_reader = |stream: Box<dyn std::io::Read + Send>, tx: tokio::sync::mpsc::UnboundedSender<String>| {
            std::thread::spawn(move || {
                for line in BufReader::new(stream).lines().flatten() {
                    if let Some(u) = extract_pinggy_url(&line) {
                        let _ = tx.send(u);
                    }
                }
            });
        };
        if let Some(s) = stdout {
            spawn_reader(Box::new(s), tx.clone());
        }
        if let Some(s) = stderr {
            spawn_reader(Box::new(s), tx.clone());
        }
        drop(tx);

        // Prefer .run.pinggy-free.link if both arrive within a short window
        let first_url = tokio::time::timeout(std::time::Duration::from_secs(12), rx.recv())
            .await
            .ok()
            .flatten()
            .ok_or_else(|| "Pinggy did not return a public URL in time".to_string())?;

        let mut best_url = first_url;
        if !best_url.ends_with(".run.pinggy-free.link") {
            if let Ok(Some(second_url)) = tokio::time::timeout(std::time::Duration::from_millis(800), rx.recv()).await {
                if second_url.ends_with(".run.pinggy-free.link") {
                    best_url = second_url;
                }
            }
        }
        // Keep draining channel in background so pipe stays clear until exit
        std::thread::spawn(move || while rx.blocking_recv().is_some() {});

        if self.generation.load(Ordering::SeqCst) != my_gen {
            return Err("Cancelled".into());
        }

        let _ = app.emit(
            "deskline-tunnel",
            json!({ "status": "verifying", "public_url": best_url, "provider": "pinggy" }),
        );
        let _ = app.emit(
            "deskline-log",
            json!({ "level": "info", "message": format!("Verifying public link {best_url}...") }),
        );

        if verify_public_health(&best_url, 6, 1500).await {
            return Ok(best_url);
        }

        self.kill_child_only();
        Err(format!("Pinggy URL {best_url} did not pass live /health check"))
    }

    async fn try_cloudflare(&self, app: &AppHandle, local_port: u16, my_gen: u64) -> Result<String, String> {
        let bin = ensure_cloudflared(app).await?;
        if self.generation.load(Ordering::SeqCst) != my_gen {
            return Err("Cancelled".into());
        }

        let _ = app.emit(
            "deskline-tunnel",
            json!({ "status": "starting", "public_url": null, "provider": "cloudflare" }),
        );
        let _ = app.emit(
            "deskline-log",
            json!({ "level": "info", "message": "Opening public HTTPS link via Cloudflare Quick Tunnel..." }),
        );

        let mut cmd = Command::new(&bin);
        cmd.args([
            "tunnel",
            "--url",
            &format!("http://127.0.0.1:{local_port}"),
            "--no-autoupdate",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        apply_no_window(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed starting cloudflared: {e}"))?;

        let stderr = child.stderr.take();
        let stdout = child.stdout.take();

        if self.generation.load(Ordering::SeqCst) != my_gen {
            let _ = child.kill();
            return Err("Cancelled".into());
        }

        if let Ok(mut guard) = self.child.lock() {
            *guard = Some(child);
        }

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        if let Some(err_stream) = stderr {
            let tx_err = tx.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(err_stream).lines().flatten() {
                    if let Some(u) = extract_trycloudflare_url(&line) {
                        let _ = tx_err.send(u);
                    }
                }
            });
        }
        if let Some(out_stream) = stdout {
            std::thread::spawn(move || {
                for _ in BufReader::new(out_stream).lines().flatten() {}
            });
        }
        drop(tx);

        let url = tokio::time::timeout(std::time::Duration::from_secs(15), rx.recv())
            .await
            .ok()
            .flatten()
            .ok_or_else(|| "Cloudflare did not return a public URL in time".to_string())?;
        std::thread::spawn(move || while rx.blocking_recv().is_some() {});

        if self.generation.load(Ordering::SeqCst) != my_gen {
            return Err("Cancelled".into());
        }

        let _ = app.emit(
            "deskline-tunnel",
            json!({ "status": "verifying", "public_url": url, "provider": "cloudflare" }),
        );
        let _ = app.emit(
            "deskline-log",
            json!({ "level": "info", "message": format!("Verifying Cloudflare link {url} (waiting for DNS)...") }),
        );

        // Wait a few seconds before the first lookup to avoid poisoning Windows negative DNS cache
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        if self.generation.load(Ordering::SeqCst) != my_gen {
            return Err("Cancelled".into());
        }

        if verify_public_health(&url, 10, 2000).await {
            return Ok(url);
        }

        self.kill_child_only();
        Err(format!("Cloudflare URL {url} did not resolve or pass /health check"))
    }

    pub async fn start(&self, app: AppHandle, local_port: u16) -> Result<(), String> {
        self.stop();
        let my_gen = self.generation.load(Ordering::SeqCst);
        let _ = app.emit(
            "deskline-tunnel",
            json!({ "status": "starting", "public_url": null, "provider": null }),
        );

        // Spawn supervisor task so the UI stays responsive and receives live progress events
        let mgr = self.clone();
        let app_bg = app.clone();
        tauri::async_runtime::spawn(async move {
            // 1) Try instant SSH tunnel (Pinggy: zero download, ~2-3s, verified live HTTPS)
            let result = match mgr.try_pinggy(&app_bg, local_port, my_gen).await {
                Ok(url) => Ok((url, "pinggy".to_string())),
                Err(e) if e == "Cancelled" => Err("Cancelled".to_string()),
                Err(pinggy_err) => {
                    let _ = app_bg.emit(
                        "deskline-log",
                        json!({ "level": "warn", "message": format!("Instant SSH tunnel unavailable ({pinggy_err}). Trying Cloudflare Quick Tunnel...") }),
                    );
                    mgr.try_cloudflare(&app_bg, local_port, my_gen)
                        .await
                        .map(|url| (url, "cloudflare".to_string()))
                }
            };

            if mgr.generation.load(Ordering::SeqCst) != my_gen {
                return;
            }

            match result {
                Ok((url, prov)) => {
                    if let Ok(mut g) = mgr.public_url.lock() {
                        *g = Some(url.clone());
                    }
                    if let Ok(mut p) = mgr.provider.lock() {
                        *p = Some(prov.clone());
                    }
                    let note = if prov == "pinggy" {
                        "Public HTTPS link verified live (Pinggy free session: 60 min, click Start & Go Online again anytime)."
                    } else {
                        "Public HTTPS link verified live (Cloudflare Quick Tunnel)."
                    };
                    let _ = app_bg.emit(
                        "deskline-tunnel",
                        json!({ "status": "online", "public_url": url, "provider": prov }),
                    );
                    let _ = app_bg.emit(
                        "deskline-log",
                        json!({ "level": "ok", "message": format!("{note} URL: {url}") }),
                    );
                }
                Err(err) if err == "Cancelled" => {}
                Err(err) => {
                    mgr.kill_child_only();
                    let _ = app_bg.emit(
                        "deskline-tunnel",
                        json!({ "status": "stopped", "public_url": null, "provider": null }),
                    );
                    let _ = app_bg.emit(
                        "deskline-log",
                        json!({ "level": "error", "message": format!("Could not open a verified public HTTPS link: {err}") }),
                    );
                }
            }
        });

        Ok(())
    }
}
