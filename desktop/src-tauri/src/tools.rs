use crate::pty::PtyManager;
use arboard::Clipboard;
use base64::Engine;
use reqwest::Client;
use screenshots::Screen;
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use sysinfo::{Pid, System};
use walkdir::WalkDir;

const IGNORED_DIRS: &[&str] = &["node_modules", ".git", ".next", "dist", "build", "target"];

#[derive(Clone)]
pub struct ToolContext {
    pub workspace_root: PathBuf,
    pub full_access: bool,
    pub pty: PtyManager,
}

fn normalize_path(base: &Path, input: &str) -> PathBuf {
    let raw = Path::new(input);
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        base.join(raw)
    };
    let mut out = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

impl ToolContext {
    pub fn resolve_path(&self, raw: &str) -> Result<PathBuf, String> {
        let root = normalize_path(&self.workspace_root, ".");
        let target = normalize_path(&root, raw);
        if self.full_access || target == root || target.starts_with(&root) {
            Ok(target)
        } else {
            Err(format!(
                "Path \"{raw}\" is outside workspace root \"{}\". Enable Full Computer Access to allow paths outside the workspace.",
                root.display()
            ))
        }
    }

    pub fn git_branch(&self) -> Option<String> {
        let out = Command::new("git")
            .args(["rev-parse", "--abbrev-ref", "HEAD"])
            .current_dir(&self.workspace_root)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let branch = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if branch.is_empty() { None } else { Some(branch) }
    }
}

pub fn build_line_diff(before: &str, after: &str) -> String {
    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();
    let max = a.len().max(b.len());
    let mut out = Vec::new();
    for i in 0..max {
        match (a.get(i), b.get(i)) {
            (Some(x), Some(y)) if x == y => out.push(format!("  {x}")),
            (Some(x), Some(y)) => {
                out.push(format!("- {x}"));
                out.push(format!("+ {y}"));
            }
            (Some(x), None) => out.push(format!("- {x}")),
            (None, Some(y)) => out.push(format!("+ {y}")),
            (None, None) => {}
        }
        if out.len() >= 400 {
            break;
        }
    }
    out.join("\n")
}

pub async fn execute_tool(
    ctx: &ToolContext,
    tool: &str,
    args: &Value,
    call_id: &str,
    client: &Client,
    relay_url: &str,
    session_id: &str,
    host_token: &str,
) -> (bool, Value) {
    let result = match tool {
        "shell_exec" => run_shell_streaming(ctx, args, call_id, client, relay_url, session_id, host_token).await,
        "read_file" => read_file(ctx, args),
        "write_file" => write_file(ctx, args),
        "edit_file" => edit_file(ctx, args),
        "delete_file" => delete_file(ctx, args),
        "move_file" => move_file(ctx, args),
        "list_dir" => list_dir(ctx, args),
        "search_files" => search_files(ctx, args),
        "git_status" => run_git(ctx, &["status", "--short", "--branch"]),
        "git_diff" => run_git(ctx, &["diff", "--stat"]),
        "process_list" => process_list(),
        "process_kill" => process_kill(args),
        "pty_start" => {
            let cmd = args.get("command").and_then(|v| v.as_str());
            let cwd = args
                .get("cwd")
                .and_then(|v| v.as_str())
                .map(|c| ctx.resolve_path(c))
                .transpose()
                .and_then(|opt| Ok(opt.unwrap_or_else(|| ctx.workspace_root.clone())));
            cwd.and_then(|dir| ctx.pty.start(cmd, &dir))
        }
        "pty_write" => {
            let id = args.get("ptyId").and_then(|v| v.as_str()).unwrap_or("");
            let data = args.get("data").and_then(|v| v.as_str()).unwrap_or("");
            ctx.pty.write(id, data)
        }
        "pty_read" => {
            let id = args.get("ptyId").and_then(|v| v.as_str()).unwrap_or("");
            let clear = args.get("clear").and_then(|v| v.as_bool()).unwrap_or(false);
            ctx.pty.read(id, clear)
        }
        "pty_kill" => {
            let id = args.get("ptyId").and_then(|v| v.as_str()).unwrap_or("");
            ctx.pty.kill(id)
        }
        "clipboard_read" => Clipboard::new()
            .and_then(|mut c| c.get_text())
            .map(|text| json!({ "content": text }))
            .map_err(|e| format!("Clipboard read failed: {e}")),
        "clipboard_write" => {
            let text = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
            Clipboard::new()
                .and_then(|mut c| c.set_text(text.to_string()))
                .map(|_| json!({ "message": format!("Copied {} chars to clipboard", text.len()) }))
                .map_err(|e| format!("Clipboard write failed: {e}"))
        }
        "open_app" => open_target(args),
        "screenshot" => capture_screenshot(),
        "system_info" => system_info(ctx),
        other => Err(format!("Unsupported tool: {other}")),
    };

    match result {
        Ok(val) => (true, val),
        Err(err) => (false, json!({ "error": err })),
    }
}

async fn post_chunk(
    client: &Client,
    relay_url: &str,
    session_id: &str,
    host_token: &str,
    call_id: &str,
    stream: &str,
    data: &str,
) {
    let url = format!("{relay_url}/api/relay/{session_id}/chunk");
    let _ = client
        .post(url)
        .bearer_auth(host_token)
        .json(&json!({ "callId": call_id, "stream": stream, "data": data }))
        .send()
        .await;
}

async fn run_shell_streaming(
    ctx: &ToolContext,
    args: &Value,
    call_id: &str,
    client: &Client,
    relay_url: &str,
    session_id: &str,
    host_token: &str,
) -> Result<Value, String> {
    let command = args
        .get("command")
        .and_then(|v| v.as_str())
        .ok_or("Missing command string")?;
    let cwd = if let Some(c) = args.get("cwd").and_then(|v| v.as_str()) {
        ctx.resolve_path(c)?
    } else {
        ctx.workspace_root.clone()
    };

    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("cmd.exe");
        c.args(["/C", command]);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-lc", command]);
        c
    };

    let mut child = cmd
        .current_dir(&cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to execute command: {e}"))?;

    let mut stdout_buf = String::new();
    let mut stderr_buf = String::new();

    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines().flatten() {
            let chunk = format!("{line}\n");
            stdout_buf.push_str(&chunk);
            post_chunk(client, relay_url, session_id, host_token, call_id, "stdout", &chunk).await;
            if stdout_buf.len() > 120_000 {
                break;
            }
        }
    }
    if let Some(stderr) = child.stderr.take() {
        for line in BufReader::new(stderr).lines().flatten() {
            let chunk = format!("{line}\n");
            stderr_buf.push_str(&chunk);
            post_chunk(client, relay_url, session_id, host_token, call_id, "stderr", &chunk).await;
            if stderr_buf.len() > 60_000 {
                break;
            }
        }
    }

    let status = child
        .wait()
        .map_err(|e| format!("Failed waiting for command: {e}"))?;
    Ok(json!({
        "stdout": stdout_buf,
        "stderr": stderr_buf,
        "exitCode": status.code().unwrap_or(0)
    }))
}

fn read_file(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let rel = args.get("path").and_then(|v| v.as_str()).ok_or("Missing path")?;
    let path = ctx.resolve_path(rel)?;
    let raw = fs::read_to_string(&path).map_err(|e| format!("Read failed: {e}"))?;
    let start = args.get("startLine").and_then(|v| v.as_u64()).map(|n| n as usize);
    let end = args.get("endLine").and_then(|v| v.as_u64()).map(|n| n as usize);
    if start.is_some() || end.is_some() {
        let lines: Vec<&str> = raw.lines().collect();
        let s = start.unwrap_or(1).saturating_sub(1);
        let e = end.unwrap_or(lines.len()).min(lines.len());
        return Ok(json!({ "content": lines.get(s..e).unwrap_or(&[]).join("\n") }));
    }
    Ok(json!({ "content": raw }))
}

fn write_file(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let rel = args.get("path").and_then(|v| v.as_str()).ok_or("Missing path")?;
    let content = args.get("content").and_then(|v| v.as_str()).ok_or("Missing content")?;
    let path = ctx.resolve_path(rel)?;
    let previous = fs::read_to_string(&path).unwrap_or_default();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    fs::write(&path, content).map_err(|e| format!("Write failed: {e}"))?;
    Ok(json!({
        "message": format!("Wrote {} chars to {rel}", content.len()),
        "diff": build_line_diff(&previous, content)
    }))
}

fn edit_file(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let rel = args.get("path").and_then(|v| v.as_str()).ok_or("Missing path")?;
    let old_text = args.get("oldText").and_then(|v| v.as_str()).ok_or("Missing oldText")?;
    let new_text = args.get("newText").and_then(|v| v.as_str()).ok_or("Missing newText")?;
    let path = ctx.resolve_path(rel)?;
    let previous = fs::read_to_string(&path).map_err(|e| format!("Read failed: {e}"))?;
    if !previous.contains(old_text) {
        return Err(format!("oldText not found in {rel}"));
    }
    let next = previous.replacen(old_text, new_text, 1);
    fs::write(&path, &next).map_err(|e| format!("Write failed: {e}"))?;
    Ok(json!({
        "message": format!("Updated {rel}"),
        "diff": build_line_diff(&previous, &next)
    }))
}

fn delete_file(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let rel = args.get("path").and_then(|v| v.as_str()).ok_or("Missing path")?;
    let path = ctx.resolve_path(rel)?;
    fs::remove_file(&path).map_err(|e| format!("Delete failed: {e}"))?;
    Ok(json!({ "message": format!("Deleted {rel}") }))
}

fn move_file(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let from = args.get("path").and_then(|v| v.as_str()).ok_or("Missing source path")?;
    let to = args.get("destination").and_then(|v| v.as_str()).ok_or("Missing destination path")?;
    let src = ctx.resolve_path(from)?;
    let dst = ctx.resolve_path(to)?;
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    fs::rename(&src, &dst).map_err(|e| format!("Move failed: {e}"))?;
    Ok(json!({ "message": format!("Moved {from} -> {to}") }))
}

fn list_dir(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let recursive = args.get("recursive").and_then(|v| v.as_bool()).unwrap_or(false);
    let abs = ctx.resolve_path(rel)?;
    let mut entries = Vec::new();
    let max_depth = if recursive { 4 } else { 1 };
    for entry in WalkDir::new(&abs)
        .min_depth(1)
        .max_depth(max_depth)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !IGNORED_DIRS.contains(&name.as_ref())
        })
        .flatten()
    {
        if entries.len() >= 300 {
            break;
        }
        let item_rel = entry
            .path()
            .strip_prefix(&ctx.workspace_root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .to_string();
        let meta = entry.metadata().ok();
        entries.push(json!({
            "name": entry.file_name().to_string_lossy(),
            "path": item_rel,
            "type": if entry.file_type().is_dir() { "directory" } else { "file" },
            "size": meta.filter(|m| m.is_file()).map(|m| m.len())
        }));
    }
    Ok(json!({ "entries": entries }))
}

fn search_files(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let query = args.get("query").and_then(|v| v.as_str()).ok_or("Missing query")?;
    let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let max_results = args.get("maxResults").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
    let abs = ctx.resolve_path(rel)?;
    let needle = query.to_lowercase();
    let mut matches = Vec::new();

    for entry in WalkDir::new(&abs)
        .max_depth(6)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !IGNORED_DIRS.contains(&name.as_ref())
        })
        .flatten()
    {
        if matches.len() >= max_results {
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(content) = fs::read_to_string(entry.path()) else {
            continue;
        };
        if content.len() > 1_000_000 {
            continue;
        }
        let item_rel = entry
            .path()
            .strip_prefix(&ctx.workspace_root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .to_string();
        for (idx, line) in content.lines().enumerate() {
            if line.to_lowercase().contains(&needle) {
                matches.push(json!({
                    "path": item_rel,
                    "line": idx + 1,
                    "preview": line.trim().chars().take(180).collect::<String>()
                }));
                if matches.len() >= max_results {
                    break;
                }
            }
        }
    }
    Ok(json!({ "matches": matches }))
}

fn run_git(ctx: &ToolContext, git_args: &[&str]) -> Result<Value, String> {
    let out = Command::new("git")
        .args(git_args)
        .current_dir(&ctx.workspace_root)
        .output()
        .map_err(|e| format!("git failed: {e}"))?;
    Ok(json!({
        "stdout": String::from_utf8_lossy(&out.stdout),
        "stderr": String::from_utf8_lossy(&out.stderr),
        "exitCode": out.status.code().unwrap_or(0)
    }))
}

fn process_list() -> Result<Value, String> {
    let mut sys = System::new_all();
    sys.refresh_all();
    let mut list: Vec<Value> = sys
        .processes()
        .iter()
        .take(60)
        .map(|(pid, proc_)| {
            json!({
                "pid": pid.as_u32(),
                "name": proc_.name().to_string_lossy(),
                "memoryBytes": proc_.memory(),
                "cpuPercent": proc_.cpu_usage()
            })
        })
        .collect();
    list.sort_by(|a, b| {
        b["memoryBytes"].as_u64().cmp(&a["memoryBytes"].as_u64())
    });
    Ok(json!({ "processes": list }))
}

fn process_kill(args: &Value) -> Result<Value, String> {
    let pid_val = args.get("pid").and_then(|v| v.as_u64()).ok_or("Missing numeric pid")?;
    let mut sys = System::new_all();
    sys.refresh_all();
    let pid = Pid::from_u32(pid_val as u32);
    let Some(proc_) = sys.process(pid) else {
        return Err(format!("Process {pid_val} not found"));
    };
    if proc_.kill() {
        Ok(json!({ "message": format!("Killed process {pid_val}") }))
    } else {
        Err(format!("OS refused to terminate process {pid_val}"))
    }
}

fn open_target(args: &Value) -> Result<Value, String> {
    let target = args
        .get("target")
        .and_then(|v| v.as_str())
        .ok_or("Missing target URL or application path")?;
    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg(target).status();
    #[cfg(target_os = "windows")]
    let status = Command::new("cmd").args(["/C", "start", "", target]).status();
    #[cfg(target_os = "linux")]
    let status = Command::new("xdg-open").arg(target).status();
    match status {
        Ok(s) if s.success() => Ok(json!({ "message": format!("Opened {target}") })),
        Ok(s) => Err(format!("Open exited with status {s}")),
        Err(e) => Err(format!("Open failed: {e}")),
    }
}

fn capture_screenshot() -> Result<Value, String> {
    let screens = Screen::all().map_err(|e| format!("Screen enumeration failed: {e}"))?;
    let screen = screens.first().ok_or("No display detected")?;
    let image = screen.capture().map_err(|e| format!("Screen capture failed: {e}"))?;
    let png_bytes = image.as_raw().to_vec();
    let b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
    Ok(json!({
        "message": format!("Captured {}x{} display", image.width(), image.height()),
        "screenshot": {
            "width": image.width(),
            "height": image.height(),
            "format": "rgba-base64",
            "previewBytes": b64.len()
        }
    }))
}

fn system_info(ctx: &ToolContext) -> Result<Value, String> {
    let mut sys = System::new_all();
    sys.refresh_all();
    Ok(json!({
        "system": {
            "hostname": System::host_name().unwrap_or_else(|| "local-host".into()),
            "platform": format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH),
            "arch": std::env::consts::ARCH,
            "nodeVersion": "Tauri v2 Native (Rust)",
            "cwd": ctx.workspace_root.display().to_string(),
            "workspaceRoot": ctx.workspace_root.display().to_string(),
            "fullAccess": ctx.full_access,
            "gitBranch": ctx.git_branch(),
            "totalMemoryMb": sys.total_memory() / 1_048_576,
            "cpuCount": sys.cpus().len()
        }
    }))
}
