mod pty;
mod relay;
mod tools;

use relay::{ConnectionConfig, RelayController};
use tauri::{AppHandle, State};

#[tauri::command]
fn start_host(
    app: AppHandle,
    controller: State<'_, RelayController>,
    config: ConnectionConfig,
) -> Result<(), String> {
    if config.relay_url.trim().is_empty()
        || config.session_id.trim().is_empty()
        || config.host_token.trim().is_empty()
    {
        return Err("Relay URL, Session ID, and Host Token are required.".into());
    }
    controller.start(app, config);
    Ok(())
}

#[tauri::command]
fn stop_host(controller: State<'_, RelayController>) {
    controller.stop();
}

#[tauri::command]
fn host_status(controller: State<'_, RelayController>) -> bool {
    controller.is_running()
}

#[tauri::command]
fn default_workspace() -> String {
    dirs::home_dir()
        .or_else(|| std::env::current_dir().ok())
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| ".".into())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_deep_link::init())
        .manage(RelayController::default())
        .invoke_handler(tauri::generate_handler![
            start_host,
            stop_host,
            host_status,
            default_workspace
        ])
        .run(tauri::generate_context!())
        .expect("error while running Deskline desktop application");
}
