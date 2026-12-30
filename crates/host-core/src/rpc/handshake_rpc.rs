// `app.handshake` handler extracted from rpc/mod.rs so the protocol version
// check and workspace restoration have a single owner. Behaviour is unchanged.

use super::*;

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    let client_version = params
        .get("protocolVersion")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as u32;
    if client_version != PROTOCOL_VERSION {
        return Err(rpc_err(
            1011,
            format!("protocol mismatch: client={client_version} host={PROTOCOL_VERSION}"),
            "PROTOCOL_MISMATCH",
        ));
    }
    let mut st = state.lock().await;
    st.handshook = true;
    // Restore the current workspace from kv → projects.
    if let Ok(Some(pid)) = st.db.kv_get("app", "currentProjectId") {
        let pid = pid
            .as_i64()
            .or_else(|| pid.as_str().and_then(|s| s.parse::<i64>().ok()));
        if let Some(pid) = pid {
            if let Ok(Some(path)) = st.db.project_path(pid) {
                if !path.is_empty() {
                    if path.starts_with(crate::db::REMOTE_PROJECT_PREFIX) {
                        if let Ok(Some(group)) = st.db.project_group_for_path(&path) {
                            st.workspace.set_remote(&group);
                        }
                    } else {
                        st.workspace.set(PathBuf::from(path));
                    }
                }
            }
        }
    }
    Ok(json!({
        "protocolVersion": PROTOCOL_VERSION,
        "version": HOST_VERSION,
        "capabilities": [
            "tools", "sessions", "providers", "secrets", "plugins", "permissions",
            "scheduled", "artifacts", "plans", "search", "turns", "notifications"
        ]
    }))
}
