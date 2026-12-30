use crate::pty::PtyManager;
use arboard::Clipboard;
use base64::Engine;
use reqwest::Client;
use screenshots::Screen;
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use sysinfo::{Pid, System};
use walkdir::WalkDir;

const IGNORED_DIRS: &[&str] = &["node_modules", ".git", ".next", "dist", "build", "target"];

fn apply_no_window(cmd: &mut Command) {
    #[cfg(target_os = "windows")]
    {
        // CREATE_NO_WINDOW prevents hidden console flashes & detached window interference
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cmd;
}

fn kill_process_tree(child: &mut std::process::Child) {
    #[cfg(target_os = "windows")]
    {
        let pid = child.id().to_string();
        let mut tk = Command::new("taskkill");
        tk.args(["/T", "/F", "/PID", &pid])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        apply_no_window(&mut tk);
        let _ = tk.status();
    }
    let _ = child.kill();
}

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

fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return strip_windows_verbatim(canon);
    }
    // Walk up to the nearest existing ancestor so new files inside symlinked dirs are still checked safely
    let mut suffix = Vec::new();
    let mut cursor = path;
    while !cursor.exists() {
        if let Some(name) = cursor.file_name() {
            suffix.push(name.to_os_string());
        } else {
            break;
        }
        if let Some(parent) = cursor.parent() {
            cursor = parent;
        } else {
            break;
        }
    }
    let mut base = fs::canonicalize(cursor)
        .map(strip_windows_verbatim)
        .unwrap_or_else(|_| cursor.to_path_buf());
    for part in suffix.into_iter().rev() {
        base.push(part);
    }
    base
}

fn is_path_within_root(target: &Path, root: &Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        let t = target.to_string_lossy().to_lowercase();
        let r = root.to_string_lossy().to_lowercase();
        let r_trimmed = r.trim_end_matches(['\\', '/']);
        t == r_trimmed || t.starts_with(&format!("{r_trimmed}\\")) || t.starts_with(&format!("{r_trimmed}/"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        target == root || target.starts_with(root)
    }
}

impl ToolContext {
    pub fn resolve_path(&self, raw: &str) -> Result<PathBuf, String> {
        let root_norm = normalize_path(&self.workspace_root, ".");
        let root = canonicalize_best_effort(&root_norm);
        let target_norm = normalize_path(&root, raw);
        let target = canonicalize_best_effort(&target_norm);
        if self.full_access || is_path_within_root(&target, &root) {
            Ok(target)
        } else {
            Err(format!(
                "Path \"{raw}\" is outside workspace root \"{}\". Enable Full Computer Access to allow paths outside the workspace.",
                root.display()
            ))
        }
    }

    pub fn git_branch(&self) -> Option<String> {
        let mut cmd = Command::new("git");
        cmd.args(["rev-parse", "--abbrev-ref", "HEAD"])
            .current_dir(&self.workspace_root);
        apply_no_window(&mut cmd);
        let out = cmd.output().ok()?;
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
        "shell_exec" => {
            run_shell_streaming(ctx, args, call_id, client, relay_url, session_id, host_token).await
        }
        "web_fetch" => web_fetch(client, args).await,
        other_tool => {
            let tool_name = other_tool.to_string();
            let ctx_bg = ctx.clone();
            let args_bg = args.clone();
            tokio::task::spawn_blocking(move || match tool_name.as_str() {
                "read_file" => read_file(&ctx_bg, &args_bg),
                "write_file" => write_file(&ctx_bg, &args_bg),
                "edit_file" => edit_file(&ctx_bg, &args_bg),
                "multi_edit" => multi_edit(&ctx_bg, &args_bg),
                "delete_file" => delete_file(&ctx_bg, &args_bg),
                "move_file" => move_file(&ctx_bg, &args_bg),
                "list_dir" => list_dir(&ctx_bg, &args_bg),
                "glob_files" => glob_files(&ctx_bg, &args_bg),
                "search_files" => search_files(&ctx_bg, &args_bg),
                "git_status" => run_git(&ctx_bg, &["status", "--short", "--branch"]),
                "git_diff" => run_git(&ctx_bg, &["diff", "--stat"]),
                "process_list" => process_list(),
                "process_kill" => process_kill(&args_bg),
                "pty_start" => {
                    let cmd = args_bg.get("command").and_then(|v| v.as_str());
                    let cwd = args_bg
                        .get("cwd")
                        .and_then(|v| v.as_str())
                        .map(|c| ctx_bg.resolve_path(c))
                        .transpose()
                        .map(|opt| opt.unwrap_or_else(|| ctx_bg.workspace_root.clone()));
                    cwd.and_then(|dir| ctx_bg.pty.start(cmd, &dir))
                }
                "pty_write" => {
                    let id = args_bg.get("ptyId").and_then(|v| v.as_str()).unwrap_or("");
                    let data = args_bg.get("data").and_then(|v| v.as_str()).unwrap_or("");
                    ctx_bg.pty.write(id, data)
                }
                "pty_read" => {
                    let id = args_bg.get("ptyId").and_then(|v| v.as_str()).unwrap_or("");
                    let clear = args_bg.get("clear").and_then(|v| v.as_bool()).unwrap_or(false);
                    ctx_bg.pty.read(id, clear)
                }
                "pty_kill" => {
                    let id = args_bg.get("ptyId").and_then(|v| v.as_str()).unwrap_or("");
                    ctx_bg.pty.kill(id)
                }
                "clipboard_read" => Clipboard::new()
                    .and_then(|mut c| c.get_text())
                    .map(|text| json!({ "content": text }))
                    .map_err(|e| format!("Clipboard read failed: {e}")),
                "clipboard_write" => {
                    let text = args_bg.get("content").and_then(|v| v.as_str()).unwrap_or("");
                    Clipboard::new()
                        .and_then(|mut c| c.set_text(text.to_string()))
                        .map(|_| json!({ "message": format!("Copied {} chars to clipboard", text.len()) }))
                        .map_err(|e| format!("Clipboard write failed: {e}"))
                }
                "open_app" => open_target(&args_bg),
                "screenshot" => capture_screenshot(),
                "system_info" => system_info(&ctx_bg),
                other => Err(format!("Unsupported tool: {other}")),
            })
            .await
            .unwrap_or_else(|e| Err(format!("Tool worker panicked: {e}")))
        }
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
    if relay_url.is_empty() {
        return;
    }
    let url = format!("{relay_url}/api/relay/{session_id}/chunk");
    let _ = client
        .post(url)
        .timeout(Duration::from_secs(4))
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

    let timeout_ms = args
        .get("timeoutMs")
        .and_then(|v| v.as_u64())
        .unwrap_or(120_000)
        .clamp(1_000, 600_000);

    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("cmd.exe");
        // /S /C "..." with raw_arg preserves inner double quotes instead of Rust's MSVC \" escaping
        // (cmd.exe does not understand \", which breaks tasklist, powershell -Command, and start "Title")
        c.raw_arg(format!("/S /C \"{command}\""));
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-lc", command]);
        c
    };

    apply_no_window(&mut cmd);
    let mut child = cmd
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to execute command: {e}"))?;

    // Drain stdout and stderr concurrently as raw UTF-8-lossy byte chunks so nothing blocks or drops
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(&'static str, String)>();
    let out_thread = child.stdout.take().map(|mut stdout| {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match stdout.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                        if tx.send(("stdout", text)).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        })
    });
    let err_thread = child.stderr.take().map(|mut stderr| {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match stderr.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                        if tx.send(("stderr", text)).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        })
    });
    drop(tx);

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut stdout_buf = String::new();
    let mut stderr_buf = String::new();
    let mut pending_out = String::new();
    let mut pending_err = String::new();
    let mut last_flush = Instant::now();
    let mut timed_out = false;
    let exit_code: Option<i32>;

    loop {
        while let Ok((stream, chunk)) = rx.try_recv() {
            if stream == "stdout" {
                if stdout_buf.len() < 512_000 {
                    stdout_buf.push_str(&chunk);
                    if pending_out.len() < 64_000 {
                        pending_out.push_str(&chunk);
                    }
                }
            } else if stderr_buf.len() < 256_000 {
                stderr_buf.push_str(&chunk);
                if pending_err.len() < 64_000 {
                    pending_err.push_str(&chunk);
                }
            }
        }

        // Batch chunk uploads so noisy commands never flood the Durable Object with 1 POST per line
        let should_flush = (!pending_out.is_empty() || !pending_err.is_empty())
            && (last_flush.elapsed() >= Duration::from_millis(750)
                || pending_out.len() >= 16_384
                || pending_err.len() >= 16_384);
        if should_flush {
            if !pending_out.is_empty() {
                let data = std::mem::take(&mut pending_out);
                post_chunk(client, relay_url, session_id, host_token, call_id, "stdout", &data).await;
            }
            if !pending_err.is_empty() {
                let data = std::mem::take(&mut pending_err);
                post_chunk(client, relay_url, session_id, host_token, call_id, "stderr", &data).await;
            }
            last_flush = Instant::now();
        }

        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("Failed checking command status: {e}"))?
        {
            exit_code = status.code();
            break;
        }

        if Instant::now() >= deadline {
            timed_out = true;
            kill_process_tree(&mut child);
            let wait_deadline = Instant::now() + Duration::from_millis(600);
            while Instant::now() < wait_deadline {
                if matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            stderr_buf.push_str(&format!("\nCommand timed out after {timeout_ms}ms\n"));
            exit_code = Some(124);
            break;
        }

        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Never block forever waiting on pipe-reader threads if a grandchild process inherited handles
    let drain_deadline = Instant::now() + Duration::from_millis(350);
    while Instant::now() < drain_deadline {
        let out_done = out_thread.as_ref().map(|t| t.is_finished()).unwrap_or(true);
        let err_done = err_thread.as_ref().map(|t| t.is_finished()).unwrap_or(true);
        while let Ok((stream, chunk)) = rx.try_recv() {
            if stream == "stdout" {
                if stdout_buf.len() < 512_000 {
                    stdout_buf.push_str(&chunk);
                }
            } else if stderr_buf.len() < 256_000 {
                stderr_buf.push_str(&chunk);
            }
        }
        if out_done && err_done {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    drop(out_thread);
    drop(err_thread);
    while let Ok((stream, chunk)) = rx.try_recv() {
        if stream == "stdout" {
            if stdout_buf.len() < 512_000 {
                stdout_buf.push_str(&chunk);
            }
        } else if stderr_buf.len() < 256_000 {
            stderr_buf.push_str(&chunk);
        }
    }

    Ok(json!({
        "stdout": stdout_buf,
        "stderr": stderr_buf,
        "exitCode": exit_code.unwrap_or(if timed_out { 124 } else { 0 })
    }))
}

fn read_file(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let rel = args.get("path").and_then(|v| v.as_str()).ok_or("Missing path")?;
    let path = ctx.resolve_path(rel)?;
    let raw = fs::read_to_string(&path).map_err(|e| format!("Read failed: {e}"))?;
    let total_bytes = raw.len();
    let lines: Vec<&str> = raw.lines().collect();
    let total_lines = lines.len();

    let start = args.get("startLine").and_then(|v| v.as_u64()).map(|n| n as usize);
    let end = args.get("endLine").and_then(|v| v.as_u64()).map(|n| n as usize);
    if start.is_some() || end.is_some() {
        let s = start.unwrap_or(1).max(1);
        let s_idx = s.saturating_sub(1).min(total_lines);
        let e_idx = end.unwrap_or(total_lines).min(total_lines);
        let slice = lines.get(s_idx..e_idx).unwrap_or(&[]).join("\n");
        return Ok(json!({
            "content": slice,
            "startLine": s,
            "endLine": e_idx,
            "totalLines": total_lines,
            "bytes": total_bytes
        }));
    }

    const MAX_FULL_READ_BYTES: usize = 400_000;
    if total_bytes > MAX_FULL_READ_BYTES {
        let mut out = String::new();
        let mut last_line = 0usize;
        for (idx, line) in lines.iter().enumerate() {
            if out.len() + line.len() + 1 > MAX_FULL_READ_BYTES {
                break;
            }
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(line);
            last_line = idx + 1;
        }
        return Ok(json!({
            "content": out,
            "truncated": true,
            "startLine": 1,
            "endLine": last_line,
            "totalLines": total_lines,
            "bytes": total_bytes,
            "note": format!("File is {total_bytes} bytes ({total_lines} lines). Pass startLine/endLine to read remaining chunks.")
        }));
    }

    Ok(json!({
        "content": raw,
        "totalLines": total_lines,
        "bytes": total_bytes
    }))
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

fn multi_edit(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let rel = args.get("path").and_then(|v| v.as_str()).ok_or("Missing path")?;
    let edits = args
        .get("edits")
        .and_then(|v| v.as_array())
        .ok_or("Missing edits array")?;
    if edits.is_empty() {
        return Err("edits array cannot be empty".into());
    }
    let path = ctx.resolve_path(rel)?;
    let previous = fs::read_to_string(&path).map_err(|e| format!("Read failed: {e}"))?;
    let mut next = previous.clone();
    for (idx, item) in edits.iter().enumerate() {
        let old_text = item
            .get("oldText")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("Edit #{idx} missing oldText"))?;
        let new_text = item
            .get("newText")
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("Edit #{idx} missing newText"))?;
        if !next.contains(old_text) {
            return Err(format!("Edit #{idx} oldText not found in {rel}"));
        }
        next = next.replacen(old_text, new_text, 1);
    }
    fs::write(&path, &next).map_err(|e| format!("Write failed: {e}"))?;
    Ok(json!({
        "message": format!("Applied {} edits to {rel}", edits.len()),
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

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    fn dp(p: &[char], t: &[char], pi: usize, ti: usize) -> bool {
        let mut pi = pi;
        let mut ti = ti;
        while pi < p.len() {
            if pi + 1 < p.len() && p[pi] == '*' && p[pi + 1] == '*' {
                while pi < p.len() && p[pi] == '*' {
                    pi += 1;
                }
                if pi < p.len() && p[pi] == '/' {
                    if dp(p, t, pi + 1, ti) {
                        return true;
                    }
                }
                for k in ti..=t.len() {
                    if dp(p, t, pi, k) {
                        return true;
                    }
                }
                return false;
            } else if p[pi] == '*' {
                pi += 1;
                for k in ti..=t.len() {
                    if k > ti && t[k - 1] == '/' {
                        break;
                    }
                    if dp(p, t, pi, k) {
                        return true;
                    }
                }
                return false;
            } else if p[pi] == '?' {
                if ti >= t.len() || t[ti] == '/' {
                    return false;
                }
                pi += 1;
                ti += 1;
            } else {
                if ti >= t.len() || p[pi].to_ascii_lowercase() != t[ti].to_ascii_lowercase() {
                    return false;
                }
                pi += 1;
                ti += 1;
            }
        }
        ti == t.len()
    }
    dp(&p, &t, 0, 0)
}

fn glob_files(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let pattern = args
        .get("pattern")
        .and_then(|v| v.as_str())
        .ok_or("Missing glob pattern")?
        .replace('\\', "/");
    let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let max_results = args
        .get("maxResults")
        .and_then(|v| v.as_u64())
        .unwrap_or(200)
        .min(1000) as usize;
    let abs = ctx.resolve_path(rel)?;
    let mut files = Vec::new();
    let match_name_only = !pattern.contains('/');

    for entry in WalkDir::new(&abs)
        .max_depth(12)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !IGNORED_DIRS.contains(&name.as_ref())
        })
        .flatten()
    {
        if files.len() >= max_results {
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let item_rel = entry
            .path()
            .strip_prefix(&ctx.workspace_root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        let target = if match_name_only {
            entry.file_name().to_string_lossy().to_string()
        } else {
            item_rel.clone()
        };
        if glob_match(&pattern, &target) {
            files.push(json!({
                "path": item_rel,
                "size": entry.metadata().map(|m| m.len()).unwrap_or(0)
            }));
        }
    }
    Ok(json!({ "files": files, "count": files.len() }))
}

fn search_files(ctx: &ToolContext, args: &Value) -> Result<Value, String> {
    let query = args.get("query").and_then(|v| v.as_str()).ok_or("Missing query")?;
    let rel = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
    let file_pattern = args
        .get("filePattern")
        .and_then(|v| v.as_str())
        .map(|s| s.replace('\\', "/"));
    let case_sensitive = args
        .get("caseSensitive")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let max_results = args
        .get("maxResults")
        .and_then(|v| v.as_u64())
        .unwrap_or(100)
        .min(500) as usize;
    let abs = ctx.resolve_path(rel)?;
    let needle = if case_sensitive {
        query.to_string()
    } else {
        query.to_lowercase()
    };
    let mut matches = Vec::new();

    for entry in WalkDir::new(&abs)
        .max_depth(10)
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
        if let Some(ref pat) = file_pattern {
            let fname = entry.file_name().to_string_lossy();
            if !glob_match(pat, &fname) {
                continue;
            }
        }
        if entry.metadata().map(|m| m.len()).unwrap_or(0) > 5_000_000 {
            continue;
        }
        let Ok(content) = fs::read_to_string(entry.path()) else {
            continue;
        };
        let item_rel = entry
            .path()
            .strip_prefix(&ctx.workspace_root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        for (idx, line) in content.lines().enumerate() {
            let hit = if case_sensitive {
                line.contains(&needle)
            } else {
                line.to_lowercase().contains(&needle)
            };
            if hit {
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
    let mut cmd = Command::new("git");
    cmd.args(git_args).current_dir(&ctx.workspace_root);
    apply_no_window(&mut cmd);
    let out = cmd.output().map_err(|e| format!("git failed: {e}"))?;
    Ok(json!({
        "stdout": String::from_utf8_lossy(&out.stdout),
        "stderr": String::from_utf8_lossy(&out.stderr),
        "exitCode": out.status.code().unwrap_or(0)
    }))
}

fn process_list() -> Result<Value, String> {
    let sys = System::new_all();
    let mut list: Vec<Value> = sys
        .processes()
        .iter()
        .map(|(pid, proc_)| {
            json!({
                "pid": pid.as_u32(),
                "name": proc_.name().to_string_lossy(),
                "memoryBytes": proc_.memory(),
                "cpuPercent": proc_.cpu_usage()
            })
        })
        .collect();
    list.sort_by(|a, b| b["memoryBytes"].as_u64().cmp(&a["memoryBytes"].as_u64()));
    list.truncate(60);
    Ok(json!({ "processes": list }))
}

fn process_kill(args: &Value) -> Result<Value, String> {
    let pid_val = args.get("pid").and_then(|v| v.as_u64()).ok_or("Missing numeric pid")?;
    let sys = System::new_all();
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
        .ok_or("Missing target URL or application path")?
        .trim();
    if target.is_empty() {
        return Err("Target cannot be empty".into());
    }
    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg(target).status();
    #[cfg(target_os = "windows")]
    let status = {
        // Avoid cmd.exe shell interpolation (&, |, >, <, ^) by using rundll32 FileProtocolHandler
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", target])
            .status()
    };
    #[cfg(target_os = "linux")]
    let status = Command::new("xdg-open").arg(target).status();
    match status {
        Ok(s) if s.success() => Ok(json!({ "message": format!("Opened {target}") })),
        Ok(s) => Err(format!("Open exited with status {s}")),
        Err(e) => Err(format!("Open failed: {e}")),
    }
}

async fn web_fetch(client: &Client, args: &Value) -> Result<Value, String> {
    let url = args
        .get("url")
        .and_then(|v| v.as_str())
        .ok_or("Missing url")?
        .trim();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("Only http:// and https:// URLs are supported".into());
    }
    let max_chars = args
        .get("maxChars")
        .and_then(|v| v.as_u64())
        .unwrap_or(100_000)
        .min(500_000) as usize;
    let resp = client
        .get(url)
        .header("User-Agent", "Deskline-Host/2.0")
        .send()
        .await
        .map_err(|e| format!("Fetch failed: {e}"))?;
    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let body = resp.text().await.map_err(|e| format!("Body read failed: {e}"))?;
    let truncated = body.len() > max_chars;
    let content: String = body.chars().take(max_chars).collect();
    Ok(json!({
        "status": status,
        "contentType": content_type,
        "truncated": truncated,
        "content": content
    }))
}

fn capture_screenshot() -> Result<Value, String> {
    let screens = Screen::all().map_err(|e| format!("Screen enumeration failed: {e}"))?;
    let screen = screens.first().ok_or("No display detected")?;
    let image = screen.capture().map_err(|e| format!("Screen capture failed: {e}"))?;
    let orig_w = image.width();
    let orig_h = image.height();

    // Downscale wide displays to max 1280px and encode as compact JPEG so it fits cleanly over JSON relays
    let dyn_img = screenshots::image::DynamicImage::ImageRgba8(image);
    let scaled = if orig_w > 1280 {
        let target_h = ((orig_h as u64 * 1280) / orig_w as u64).max(1) as u32;
        dyn_img.resize(1280, target_h, screenshots::image::imageops::FilterType::Triangle)
    } else {
        dyn_img
    };
    let out_w = scaled.width();
    let out_h = scaled.height();
    let rgb = scaled.to_rgb8();

    let mut jpeg_bytes = Vec::new();
    let mut encoder = screenshots::image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_bytes, 75);
    encoder
        .encode(
            rgb.as_raw(),
            out_w,
            out_h,
            screenshots::image::ColorType::Rgb8,
        )
        .map_err(|e| format!("JPEG encode failed: {e}"))?;

    let b64 = base64::engine::general_purpose::STANDARD.encode(&jpeg_bytes);
    Ok(json!({
        "message": format!("Captured {orig_w}x{orig_h} display (encoded {out_w}x{out_h} JPEG, {} KB)", jpeg_bytes.len() / 1024),
        "screenshot": {
            "width": out_w,
            "height": out_h,
            "format": "jpeg-base64",
            "mimeType": "image/jpeg",
            "previewBytes": jpeg_bytes.len(),
            "dataBase64": b64
        }
    }))
}

fn system_info(ctx: &ToolContext) -> Result<Value, String> {
    let sys = System::new_all();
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
