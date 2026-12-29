use reqwest::Client;
use serde::Serialize;
use serde_json::json;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

#[derive(Debug, Clone, Serialize)]
pub struct TunnelStatus {
    pub active: bool,
    pub public_url: Option<String>,
}

#[derive(Clone, Default)]
pub struct TunnelManager {
    child: Arc<Mutex<Option<Child>>>,
    public_url: Arc<Mutex<Option<String>>>,
}

fn managed_binary_path() -> Option<PathBuf> {
    let base = dirs::data_local_dir().or_else(dirs::home_dir)?;
    #[cfg(target_os = "windows")]
    let path = base.join("Deskline").join("bin").join("cloudflared.exe");
    #[cfg(not(target_os = "windows"))]
    let path = base.join("deskline").join("bin").join("cloudflared");
    Some(path)
}

fn find_system_cloudflared() -> Option<PathBuf> {
    let cmd = if cfg!(target_os = "windows") { "where" } else { "which" };
    let out = Command::new(cmd).arg("cloudflared").output().ok()?;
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
    if let Some(sys) = find_system_cloudflared() {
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
        json!({ "status": "downloading", "public_url": null }),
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

fn extract_trycloudflare_url(line: &str) -> Option<String> {
    let needle = "https://";
    let mut start = 0;
    while let Some(idx) = line[start..].find(needle) {
        let abs = start + idx;
        let rest = &line[abs..];
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '|' || c == '"' || c == '\'' || c == ')')
            .unwrap_or(rest.len());
        let candidate = &rest[..end];
        if candidate.contains(".trycloudflare.com") && !candidate.contains("api.trycloudflare.com") {
            return Some(candidate.trim_end_matches('/').to_string());
        }
        start = abs + needle.len();
    }
    None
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
        TunnelStatus { active, public_url }
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        if let Ok(mut url_guard) = self.public_url.lock() {
            *url_guard = None;
        }
    }

    pub async fn start(&self, app: AppHandle, local_port: u16) -> Result<(), String> {
        self.stop();

        let bin = ensure_cloudflared(&app).await?;
        let _ = app.emit(
            "deskline-tunnel",
            json!({ "status": "starting", "public_url": null }),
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
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed starting cloudflared: {e}"))?;

        let stderr = child.stderr.take();
        let stdout = child.stdout.take();

        if let Ok(mut guard) = self.child.lock() {
            *guard = Some(child);
        }

        let url_arc = Arc::clone(&self.public_url);
        let app_err = app.clone();
        let child_arc = Arc::clone(&self.child);
        if let Some(err_stream) = stderr {
            std::thread::spawn(move || {
                let mut found = false;
                for line in BufReader::new(err_stream).lines().flatten() {
                    if !found {
                        if let Some(url) = extract_trycloudflare_url(&line) {
                            found = true;
                            if let Ok(mut g) = url_arc.lock() {
                                *g = Some(url.clone());
                            }
                            let _ = app_err.emit(
                                "deskline-tunnel",
                                json!({ "status": "online", "public_url": url }),
                            );
                            let _ = app_err.emit(
                                "deskline-log",
                                json!({ "level": "ok", "message": format!("Public link ready: {url}") }),
                            );
                        }
                    }
                }
                // Tunnel exited
                let was_active = child_arc
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .is_some();
                if let Ok(mut g) = url_arc.lock() {
                    *g = None;
                }
                if was_active || found {
                    let _ = app_err.emit(
                        "deskline-tunnel",
                        json!({ "status": "stopped", "public_url": null }),
                    );
                }
            });
        }

        // Drain stdout quietly so the pipe never fills
        if let Some(out_stream) = stdout {
            std::thread::spawn(move || {
                for _ in BufReader::new(out_stream).lines().flatten() {}
            });
        }

        Ok(())
    }
}
