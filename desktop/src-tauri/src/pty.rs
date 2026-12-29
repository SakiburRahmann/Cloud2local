use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;
use uuid::Uuid;

struct PtySession {
    writer: Box<dyn Write + Send>,
    _master: Box<dyn MasterPty + Send>,
    output: Arc<Mutex<String>>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
}

#[derive(Clone, Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
}

impl PtyManager {
    pub fn start(&self, command: Option<&str>, cwd: &Path) -> Result<Value, String> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 32,
                cols: 120,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {e}"))?;

        let mut cmd = if let Some(c) = command {
            #[cfg(target_os = "windows")]
            let mut b = CommandBuilder::new("cmd.exe");
            #[cfg(target_os = "windows")]
            b.args(["/C", c]);

            #[cfg(not(target_os = "windows"))]
            let mut b = CommandBuilder::new("sh");
            #[cfg(not(target_os = "windows"))]
            b.args(["-lc", c]);
            b
        } else {
            #[cfg(target_os = "windows")]
            let b = CommandBuilder::new("powershell.exe");
            #[cfg(not(target_os = "windows"))]
            let b = CommandBuilder::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into()));
            b
        };
        cmd.cwd(cwd);

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn PTY process: {e}"))?;
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to open PTY writer: {e}"))?;

        let output = Arc::new(Mutex::new(String::new()));
        let out_clone = Arc::clone(&output);

        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let chunk = String::from_utf8_lossy(&buf[..n]);
                        if let Ok(mut guard) = out_clone.lock() {
                            guard.push_str(&chunk);
                            if guard.len() > 200_000 {
                                let drain = guard.len() - 200_000;
                                guard.drain(..drain);
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let id = Uuid::new_v4().to_string();
        let session = PtySession {
            writer,
            _master: pair.master,
            output,
            child,
        };
        self.sessions
            .lock()
            .map_err(|_| "PTY lock poisoned".to_string())?
            .insert(id.clone(), session);

        Ok(json!({
            "ptyId": id,
            "message": format!("Started persistent PTY session {id}")
        }))
    }

    pub fn write(&self, pty_id: &str, data: &str) -> Result<Value, String> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| "PTY lock poisoned".to_string())?;
        let session = guard
            .get_mut(pty_id)
            .ok_or_else(|| format!("Unknown PTY session {pty_id}"))?;
        session
            .writer
            .write_all(data.as_bytes())
            .and_then(|_| session.writer.flush())
            .map_err(|e| format!("Failed to write to PTY: {e}"))?;
        Ok(json!({ "ptyId": pty_id, "message": format!("Wrote {} bytes", data.len()) }))
    }

    pub fn read(&self, pty_id: &str, clear: bool) -> Result<Value, String> {
        let guard = self
            .sessions
            .lock()
            .map_err(|_| "PTY lock poisoned".to_string())?;
        let session = guard
            .get(pty_id)
            .ok_or_else(|| format!("Unknown PTY session {pty_id}"))?;
        let mut out_guard = session
            .output
            .lock()
            .map_err(|_| "PTY output lock poisoned".to_string())?;
        let text = out_guard.clone();
        if clear {
            out_guard.clear();
        }
        Ok(json!({ "ptyId": pty_id, "stdout": text }))
    }

    pub fn kill(&self, pty_id: &str) -> Result<Value, String> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| "PTY lock poisoned".to_string())?;
        let mut session = guard
            .remove(pty_id)
            .ok_or_else(|| format!("Unknown PTY session {pty_id}"))?;
        session
            .child
            .kill()
            .map_err(|e| format!("Failed to kill PTY process: {e}"))?;
        Ok(json!({ "ptyId": pty_id, "message": format!("Terminated PTY session {pty_id}") }))
    }

    pub fn kill_all(&self) {
        if let Ok(mut guard) = self.sessions.lock() {
            for (_, mut session) in guard.drain() {
                let _ = session.child.kill();
            }
        }
    }
}
