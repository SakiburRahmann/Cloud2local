mod pty;
mod relay;
mod server;
mod tools;
mod tunnel;

use relay::{AutoRelaySession, ConnectionConfig, RelayController};
use server::{StandaloneConfig, StandaloneServer, StandaloneStatus};
use tauri::{AppHandle, Manager, State, WindowEvent};
use tunnel::{TunnelManager, TunnelStatus};

// ===== Standalone local server commands =====

#[tauri::command]
async fn start_standalone(
    app: AppHandle,
    server: State<'_, StandaloneServer>,
    config: StandaloneConfig,
) -> Result<StandaloneStatus, String> {
    server.start(app, config).await
}

#[tauri::command]
fn stop_standalone(
    server: State<'_, StandaloneServer>,
    tunnel: State<'_, TunnelManager>,
    relay: State<'_, RelayController>,
) {
    tunnel.stop();
    relay.stop();
    server.stop();
}

#[tauri::command]
fn standalone_status(server: State<'_, StandaloneServer>) -> StandaloneStatus {
    server.status()
}

#[tauri::command]
fn update_standalone_config(
    server: State<'_, StandaloneServer>,
    config: StandaloneConfig,
) {
    server.update_config(config);
}

#[tauri::command]
fn rotate_agent_token(server: State<'_, StandaloneServer>) -> String {
    server.rotate_token()
}

#[tauri::command]
async fn rotate_relay_agent_token(relay: State<'_, RelayController>) -> Result<String, String> {
    relay.rotate_agent_token().await
}

#[tauri::command]
async fn update_relay_permission_mode(
    relay: State<'_, RelayController>,
    mode: String,
) -> Result<(), String> {
    relay.update_permission_mode(&mode).await
}

#[tauri::command]
async fn resolve_approval(
    server: State<'_, StandaloneServer>,
    relay: State<'_, RelayController>,
    call_id: String,
    approve: bool,
    via: Option<String>,
) -> Result<bool, String> {
    if via.as_deref() == Some("relay") {
        relay.approve_call(&call_id, approve).await?;
        return Ok(true);
    }
    Ok(server.resolve_approval(&call_id, approve))
}

#[tauri::command]
async fn start_tunnel(
    app: AppHandle,
    server: State<'_, StandaloneServer>,
    tunnel: State<'_, TunnelManager>,
) -> Result<(), String> {
    let status = server.status();
    if !status.running {
        return Err("Start Deskline first before opening a public link.".into());
    }
    tunnel.start(app, status.port).await
}

#[tauri::command]
async fn start_online(
    app: AppHandle,
    relay: State<'_, RelayController>,
    relay_url: Option<String>,
    workspace_root: String,
    full_access: bool,
    permission_mode: String,
) -> Result<AutoRelaySession, String> {
    relay
        .start_auto_relay(app, relay_url, workspace_root, full_access, permission_mode)
        .await
}

#[tauri::command]
async fn start_tailscale_funnel(
    app: AppHandle,
    server: State<'_, StandaloneServer>,
    tunnel: State<'_, TunnelManager>,
    config: StandaloneConfig,
) -> Result<StandaloneStatus, String> {
    let status = server.start(app.clone(), config).await?;
    if let Err(err) = tunnel.start_tailscale_funnel(app, status.port).await {
        server.stop();
        return Err(err);
    }
    Ok(status)
}

#[tauri::command]
fn stop_tunnel(tunnel: State<'_, TunnelManager>) {
    tunnel.stop();
}

#[tauri::command]
fn tunnel_status(tunnel: State<'_, TunnelManager>) -> TunnelStatus {
    tunnel.status()
}

// ===== Optional manual external relay commands =====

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
        .manage(StandaloneServer::default())
        .manage(TunnelManager::default())
        .manage(RelayController::default())
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                let app = window.app_handle();
                app.state::<TunnelManager>().stop();
                app.state::<StandaloneServer>().stop();
                app.state::<RelayController>().stop();
            }
        })
        .invoke_handler(tauri::generate_handler![
            start_standalone,
            stop_standalone,
            standalone_status,
            update_standalone_config,
            rotate_agent_token,
            rotate_relay_agent_token,
            update_relay_permission_mode,
            resolve_approval,
            start_tunnel,
            start_online,
            start_tailscale_funnel,
            stop_tunnel,
            tunnel_status,
            start_host,
            stop_host,
            host_status,
            default_workspace
        ])
        .run(tauri::generate_context!())
        .expect("error while running Deskline desktop application");
}
