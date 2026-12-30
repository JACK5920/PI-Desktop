// RPC request dispatch: handshake gate, per-domain prefix routing and the
// remaining operations fallback, extracted from rpc/mod.rs so transport
// (serve/stdio) and routing stay separate. Behaviour is unchanged.

use std::sync::Arc;

use serde_json::Value;
use tokio::sync::{mpsc, Mutex};

use super::*;
use crate::state::AppState;

pub(super) async fn handle_request(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value, JsonRpcError> {
    if method != "app.handshake" {
        let st = state.lock().await;
        if !st.handshook {
            return Err(rpc_err(1001, "handshake required", "UNAUTHORIZED"));
        }
        if st.shutting_down {
            return Err(rpc_err(1001, "host is shutting down", "HOST_SHUTTING_DOWN"));
        }
    }

    if method.starts_with("computer.") {
        return computer_rpc::handle(state, method, params).await;
    }

    if method.starts_with("configSync.") {
        return config_sync_rpc::handle(state, method, params, tx)
            .await
            .map_err(config_sync_rpc_err);
    }

    if method.starts_with("backgroundJobs.") {
        return background_jobs::handle(state, method, params).await;
    }

    if method.starts_with("tools.fileBatch") {
        return file_batches::handle(state, method, params).await;
    }

    if method.starts_with("plans.") || method.starts_with("goals.") {
        return plans_rpc::handle(state, method, params, tx.clone()).await;
    }

    if method.starts_with("plugin.session.")
        || method.starts_with("plugin.usage.")
        || method.starts_with("session.managed")
    {
        return plugin_session_rpc::handle(state, method, params).await;
    }

    if method.starts_with("session.") {
        return session_rpc::handle(state, method, params).await;
    }

    if method.starts_with("plugins.")
        || method.starts_with("market.")
        || method.starts_with("secrets.")
    {
        return plugins_rpc::handle(state, method, params, tx.clone()).await;
    }

    if method.starts_with("settings.")
        || method.starts_with("providers.")
        || method.starts_with("project.")
        || method.starts_with("projects.")
        || method.starts_with("workspace.")
    {
        return settings_projects_rpc::handle(state, method, params).await;
    }

    if method == "app.handshake" {
        return super::handshake_rpc::handle(state, &params).await;
    }

    operations_rpc::handle(state, method, params, tx).await
}
