// RPC handlers for the plugin session and plugin usage domains, extracted from rpc/mod.rs
// so the main dispatch match stays readable. Behaviour is unchanged.

use std::sync::Arc;

use serde_json::Value;
use tokio::sync::Mutex;

use super::*;
use crate::state::AppState;

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "plugin.session.createManaged"
        | "plugin.session.appendManaged"
        | "plugin.session.setManagedModel" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            match method {
                "plugin.session.createManaged" => {
                    plugin_sessions::managed::create(&st.db, plugin_id, &params)
                        .map_err(plugin_session_rpc_err)
                }
                "plugin.session.appendManaged" => {
                    plugin_sessions::managed::append(&st.db, plugin_id, &params)
                        .map_err(plugin_session_rpc_err)
                }
                _ => plugin_sessions::managed::set_model(&st.db, plugin_id, &params)
                    .map_err(plugin_session_rpc_err),
            }
        }
        "session.managedGrantRef" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            plugin_sessions::managed::grant_ref(&st.db, plugin_id, &params)
                .map_err(plugin_session_rpc_err)
        }
        "session.managedAuthorizeRef" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            plugin_sessions::managed::authorize_ref(&st.db, plugin_id, &params)
                .map_err(plugin_session_rpc_err)
        }
        "session.managedOwner" => {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let owner = plugin_sessions::managed::owner(&st.db, session_id)
                .map_err(plugin_session_rpc_err)?;
            Ok(json!({"pluginId": owner}))
        }
        "plugin.session.import" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            if !st.allow_plugin_import(plugin_id, false) {
                return Err(rpc_err(1006, "plugin import rate exceeded", "RATE_LIMITED"));
            }
            let result = plugin_sessions::import(&st.db, plugin_id, &params)
                .map_err(plugin_session_rpc_err)?;
            Ok(result)
        }
        "plugin.session.importBatch" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            if !st.allow_plugin_import(plugin_id, true) {
                return Err(rpc_err(
                    1006,
                    "plugin batch import rate exceeded",
                    "RATE_LIMITED",
                ));
            }
            let result = plugin_sessions::import_batch(&st.db, plugin_id, &params)
                .map_err(plugin_session_rpc_err)?;
            Ok(result)
        }
        "plugin.session.list" => {
            let plugin_id = plugin_session_plugin_id(&params)?;
            let scope = plugin_session_scope(&params)?;
            let st = state.lock().await;
            plugin_sessions::list(&st.db, plugin_id, scope, &params).map_err(plugin_session_rpc_err)
        }
        "plugin.session.get" => {
            let plugin_id = plugin_session_plugin_id(&params)?;
            let scope = plugin_session_scope(&params)?;
            let st = state.lock().await;
            plugin_sessions::get(&st.db, plugin_id, scope, &params).map_err(plugin_session_rpc_err)
        }
        "plugin.session.listMessages" => {
            let plugin_id = plugin_session_plugin_id(&params)?;
            let scope = plugin_session_scope(&params)?;
            let st = state.lock().await;
            plugin_sessions::list_messages(&st.db, plugin_id, scope, &params)
                .map_err(plugin_session_rpc_err)
        }
        "plugin.session.autoTitleContext" => {
            let plugin_id = plugin_session_plugin_id(&params)?;
            let st = state.lock().await;
            plugin_sessions::auto_title_context(&st.db, plugin_id, &params)
                .map_err(plugin_session_rpc_err)
        }
        "plugin.session.setAutoTitle" => {
            let plugin_id = plugin_session_plugin_id(&params)?;
            let st = state.lock().await;
            plugin_sessions::set_auto_title(&st.db, plugin_id, &params)
                .map_err(plugin_session_rpc_err)
        }
        "plugin.session.rename" => {
            let plugin_id = plugin_session_plugin_id(&params)?;
            let scope = plugin_session_scope(&params)?;
            let st = state.lock().await;
            plugin_sessions::rename(&st.db, plugin_id, scope, &params)
                .map_err(plugin_session_rpc_err)
        }
        "plugin.session.delete" => {
            let plugin_id = plugin_session_plugin_id(&params)?;
            let scope = plugin_session_scope(&params)?;
            let mut st = state.lock().await;
            // Ownership no longer bounds the target under `.all`, so the
            // frequency brake is what stays (ADR 0351 §5).
            if !st.allow_plugin_delete(plugin_id) {
                return Err(rpc_err(1006, "plugin delete rate exceeded", "RATE_LIMITED"));
            }
            plugin_sessions::delete(&st.db, plugin_id, scope, &params)
                .map_err(plugin_session_rpc_err)
        }
        "plugin.session.appendMessage"
        | "plugin.session.replaceMessages"
        | "plugin.session.deleteMessage"
        | "plugin.session.truncateFrom" => {
            let plugin_id = plugin_session_plugin_id(&params)?;
            let scope = plugin_session_scope(&params)?;
            let mut st = state.lock().await;
            if !st.allow_plugin_message_write(plugin_id) {
                return Err(rpc_err(
                    1006,
                    "plugin message write rate exceeded",
                    "RATE_LIMITED",
                ));
            }
            match method {
                "plugin.session.appendMessage" => {
                    plugin_sessions::append_message(&st.db, plugin_id, scope, &params)
                }
                "plugin.session.replaceMessages" => {
                    plugin_sessions::replace_messages(&st.db, plugin_id, scope, &params)
                }
                "plugin.session.deleteMessage" => {
                    plugin_sessions::delete_message(&st.db, plugin_id, scope, &params)
                }
                _ => plugin_sessions::truncate_from(&st.db, plugin_id, scope, &params),
            }
            .map_err(plugin_session_rpc_err)
        }
        "plugin.usage.listTurns" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let page =
                plugin_usage::list_turns_page(&st.db, &params).map_err(plugin_session_rpc_err)?;
            tracing::debug!(
                method = "plugin.usage.listTurns",
                plugin_id,
                count = page["turns"].as_array().map(Vec::len).unwrap_or(0),
                "plugin usage rpc served"
            );
            Ok(page)
        }
        _ => Err(rpc_err(
            1002,
            format!("unknown plugin session rpc method: {method}"),
            "INVALID_PARAMS",
        )),
    }
}
