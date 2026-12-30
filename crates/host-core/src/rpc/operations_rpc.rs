// RPC handlers for the remaining host RPC domains, extracted from rpc/mod.rs
// so the main dispatch match stays readable. Behaviour is unchanged.

use std::sync::Arc;

use serde_json::Value;
use tokio::sync::{mpsc, Mutex};

use super::*;
use crate::state::AppState;

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value, JsonRpcError> {
    match method {
        "visualizations.readFragment" => gen_ui::read_fragment(state, params).await,
        "tools.remoteComplete" | "tools.workspaceExecute" | "tools.workspaceAbort" => {
            remote_tools::handle(state, method, params, tx).await
        }
        "app.health" => {
            let st = state.lock().await;
            let budget = st.tool_budget.snapshot();
            Ok(json!({
                "ok": true,
                "protocolVersion": PROTOCOL_VERSION,
                "version": HOST_VERSION,
                "uptimeMs": st.uptime_ms(),
                "toolBudget": {
                    "active": budget.active,
                    "queued": budget.queued,
                    "total": budget.total,
                    "shell": budget.shell,
                    "reads": budget.reads,
                    "mutations": budget.mutations,
                    "plugins": budget.plugins
                }
            }))
        }
        "window.setNativeCornerPreference" => window_corner_rpc::handle(params),
        "keyboard.setGlobalShortcut" => {
            let binding = params
                .get("binding")
                .and_then(|value| value.as_str())
                .unwrap_or_default();
            let enabled = crate::keyboard::uses_windows_fallback(binding);
            crate::keyboard::set_enabled(enabled);
            Ok(json!({ "enabled": enabled }))
        }
        "app.getVersion" => Ok(json!({
            "name": "pi-desktop-host-core",
            "version": HOST_VERSION,
            "protocolVersion": PROTOCOL_VERSION
        })),
        "review.rollback" => {
            let session_id = params
                .get("sessionId")
                .and_then(|value| value.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let snapshot_id = params
                .get("snapshotId")
                .and_then(|value| value.as_str())
                .ok_or_else(|| rpc_err(1002, "snapshotId required", "INVALID_PARAMS"))?;
            let budget = {
                let st = state.lock().await;
                if remote_tools::session_remote_workspace(&st, session_id)?.is_some() {
                    return Err(rpc_err(
                        1002,
                        "remote workspace rollback is unavailable",
                        "CAPABILITY_UNAVAILABLE",
                    ));
                }
                st.tool_budget.clone()
            };
            let permit = Arc::new(
                budget
                    .acquire_files(
                        session_id,
                        "Write",
                        false,
                        crate::file_resources::FileResources::fence(true),
                        None,
                    )
                    .await
                    .map_err(|e| rpc_err(1000, e.message(), e.code()))?,
            );
            let _rollback_lease = permit.clone();
            let (data_dir, workspace_root) = {
                let st = state.lock().await;
                // Session/worktree state may have changed while admission waited.
                (
                    st.data_dir.clone(),
                    resolve_tool_workspace(&st, session_id)?,
                )
            };
            let session = session_id.to_string();
            let snapshot = snapshot_id.to_string();
            let root = workspace_root.clone();
            let outcome = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                review::rollback_change(
                    &data_dir,
                    &session,
                    &snapshot,
                    root.as_deref().map(Path::new),
                )
            })
            .await
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let st = state.lock().await;
            if matches!(outcome.status, "rolledBack" | "alreadyRolledBack") {
                if let Some(root) = workspace_root.as_deref() {
                    let resolved = std::path::Path::new(root).join(&outcome.path);
                    st.hashline.invalidate_path(
                        session_id,
                        &crate::tools::hashline::canonical_key(&resolved),
                    );
                }
                sessions::update_tool_review_state(
                    &st.db,
                    session_id,
                    &outcome.message_id,
                    snapshot_id,
                    "rolledBack",
                )
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
            }
            Ok(serde_json::to_value(outcome)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?)
        }
        "commandShells.list" => {
            let st = state.lock().await;
            let catalog = command_shell_catalog(&st)?;
            serde_json::to_value(catalog).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
        }
        "todos.get" => {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_ARGUMENT"))?;
            let st = state.lock().await;
            todos::get_from(&st, session_id)
        }
        "notification.list" => {
            let unread_only = params
                .get("unreadOnly")
                .and_then(|value| value.as_bool())
                .unwrap_or(false);
            let limit = params
                .get("limit")
                .and_then(|value| value.as_i64())
                .unwrap_or(crate::db::NOTIFICATION_KEEP);
            let st = state.lock().await;
            let (notifications, unread_count) = notifications::list(&st.db, unread_only, limit)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({
                "notifications": notifications,
                "unreadCount": unread_count
            }))
        }
        "notification.markRead" => {
            let id = params
                .get("id")
                .and_then(|value| value.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let ok = notifications::mark_read(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": ok }))
        }
        "notification.markAllRead" => {
            let st = state.lock().await;
            notifications::mark_all_read(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        "notification.clear" => {
            let st = state.lock().await;
            notifications::clear(&st.db).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        "search.sessions" => {
            let query = params.get("query").and_then(|v| v.as_str()).unwrap_or("");
            if query.chars().count() > 500 {
                return Err(rpc_err(
                    1001,
                    "query exceeds 500 characters",
                    "INVALID_ARGUMENT",
                ));
            }
            let offset = params.get("offset").and_then(|v| v.as_i64()).unwrap_or(0);
            // The desktop merges this cursor with the sidecar's cursorless
            // native catalog, so it asks for the whole prefix in one reply
            // instead of walking the query from the beginning once per page.
            // The default keeps the thirty-row contract for every other
            // caller, and host-core clamps the request to a bounded maximum.
            let limit = params
                .get("limit")
                .and_then(|v| v.as_i64())
                .unwrap_or(crate::session_search::SEARCH_PAGE_SIZE);
            let st = state.lock().await;
            let page = crate::session_search::search(&st.db, query, offset, limit)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!(page))
        }
        "search.context" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let message_id = params
                .get("messageId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let query = params.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let direction = params
                .get("direction")
                .and_then(|v| v.as_str())
                .unwrap_or("around");
            if session_id.is_empty()
                || message_id.is_empty()
                || query.chars().count() > 500
                || !matches!(direction, "around" | "before" | "after")
            {
                return Err(rpc_err(1001, "invalid search context", "INVALID_ARGUMENT"));
            }
            let st = state.lock().await;
            let context =
                crate::session_search::context(&st.db, session_id, message_id, direction, query)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    .ok_or_else(|| rpc_err(1007, "message not found", "NOT_FOUND"))?;
            Ok(json!(context))
        }
        "search.query" => {
            let query = params
                .get("query")
                .or_else(|| params.get("q"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let limit = params.get("limit").and_then(|v| v.as_i64()).unwrap_or(20);
            let st = state.lock().await;
            let hits = sessions::search_messages(&st.db, query, limit)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "hits": hits }))
        }
        "stats.getTokenUsageHistory" => {
            let bucket = params
                .get("bucket")
                .and_then(|v| v.as_str())
                .unwrap_or("day");

            let st = state.lock().await;
            let history = sessions::get_token_usage_history(
                &st.db,
                params.get("startDate").and_then(|v| v.as_i64()),
                params.get("endDate").and_then(|v| v.as_i64()),
                bucket,
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(history)
        }
        "artifacts.list" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let turn_id = params.get("turnId").and_then(|v| v.as_str());
            let limit = params.get("limit").and_then(|v| v.as_i64()).unwrap_or(200);
            let offset = params
                .get("offset")
                .and_then(|v| v.as_i64())
                .unwrap_or(0)
                .max(0);
            let st = state.lock().await;
            let total = artifacts::count(&st.db, session_id, turn_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let artifacts = artifacts::list_page(&st.db, session_id, turn_id, limit, offset)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let has_more = (offset as usize).saturating_add(artifacts.len()) < total;
            Ok(
                json!({ "artifacts": artifacts, "total": total, "hasMore": has_more, "offset": offset }),
            )
        }
        method if method.starts_with("scheduled.") => {
            let st = state.lock().await;
            scheduled_rpc::handle(&st, method, params)
        }
        method if method.starts_with("worktree.") => {
            worktree_rpc::handle(&state, method, params).await
        }
        "tools.list" => {
            let mut definitions = tools::builtin_tool_defs();
            let st = state.lock().await;
            if scheduled_settings::enabled(&st)? {
                if let Some(items) = definitions.as_array_mut() {
                    items.extend(scheduled_tools::definitions());
                }
            }
            Ok(json!({ "tools": definitions }))
        }
        "backgroundTasks.list" => {
            let st = state.lock().await;
            Ok(json!({
                "tasks": st.background_tasks.summaries(),
                // The change counter is the single version source: supervisors
                // bump it on every transition and the renderer re-lists on the
                // matching notification.
                "version": background_tasks::change_counter(),
            }))
        }
        "backgroundTasks.output" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            match background_tasks::task_output(&st.background_tasks, id).await {
                Ok(Some(output)) => Ok(output),
                // `NOT_FOUND` is the registered, documented code for an unknown
                // entity id; a dedicated TASK_NOT_FOUND would be a new contract
                // (ErrorCodes + 08-error-codes) for no behavioural gain.
                Ok(None) => Err(rpc_err(1007, "task not found", "NOT_FOUND")),
                Err(message) => Err(rpc_err(1000, message, "INTERNAL")),
            }
        }
        "backgroundTasks.stop" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            // Signalling is enough: the supervisor kills the tree, records the
            // terminal state, and bumps the change counter, which fans out the
            // `backgroundTasks.changed` notification for this same task.
            let found = background_tasks::stop_task(&st.background_tasks, id)
                .await
                .map_err(|message| rpc_err(1000, message, "INTERNAL"))?;
            Ok(json!({ "ok": true, "found": found }))
        }
        "tools.execute" => tools_execute_rpc::execute(state, params, tx).await,
        "tools.abort" => {
            let session_id = params
                .get("sessionId")
                .and_then(|value| value.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|value| value.as_str())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            let tool_name = params.get("toolName").and_then(Value::as_str);
            let mut st = state.lock().await;
            let permission_found = st.cancel_pending_permission(session_id, tool_call_id);
            let (cancellation_found, queued) = match tool_name {
                Some("Bash" | "GenerateImages") => st.abort_or_queue_bash(session_id, tool_call_id),
                Some(name) => st.abort_or_queue_tool(session_id, tool_call_id, name),
                None => {
                    let active_tool = st.abort_active_tool(session_id, tool_call_id);
                    if active_tool {
                        (true, false)
                    } else {
                        st.abort_or_queue_bash(session_id, tool_call_id)
                    }
                }
            };
            let remote = match sessions::session_summary(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            {
                Some(_) => remote_tools::session_remote_workspace(&st, session_id)?.is_some(),
                None => false,
            };
            if remote {
                send_notification(
                    &tx,
                    "tools.remoteAbort",
                    json!({ "sessionId": session_id, "toolCallId": tool_call_id }),
                );
            }
            let found = cancellation_found || permission_found;
            Ok(json!({
                "ok": true,
                "found": found,
                "queued": queued,
                "aborted": found || queued
            }))
        }
        "tools.skipPending" => tool_control::skip(state, params).await,
        "permissions.evaluate" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let tool_name = params
                .get("toolName")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let declared_risk = params.get("declaredRisk").and_then(|v| v.as_str());
            let plan_safe_actions: Option<Vec<String>> = params
                .get("planSafeActions")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(str::to_string))
                        .collect()
                })
                .filter(|items: &Vec<String>| !items.is_empty());
            let st = state.lock().await;
            let Some(mode) = sessions::session_mode(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            else {
                return Err(rpc_err(1007, "session not found", "SESSION_NOT_FOUND"));
            };
            let session_pm = sessions::session_permission_mode(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let default_pm = st
                .db
                .get_setting("app")
                .ok()
                .flatten()
                .and_then(|settings| {
                    settings
                        .get("defaultPermissionMode")
                        .and_then(|value| value.as_str())
                        .map(str::to_string)
                });
            let effective_pm = effective_permission_mode(
                &mode,
                session_pm.as_deref(),
                default_pm.as_deref(),
                None,
            );
            let args = params.get("args").cloned().unwrap_or_else(|| json!({}));
            let workspace_path = resolve_tool_workspace_for_call(&st, session_id, &args)?;
            let external_path_permission =
                if remote_tools::session_remote_workspace(&st, session_id)?.is_some() {
                    remote_tools::requires_external_permission(
                        workspace_path.as_deref(),
                        tool_name,
                        &args,
                    )
                } else {
                    requires_external_path_permission(
                        workspace_path.as_deref(),
                        &local_contained_roots(&st.data_dir, session_id, false),
                        tool_name,
                        &args,
                    )
                };
            let decision = st
                .permissions
                .evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                    session_id,
                    tool_name,
                    mode: &mode,
                    permission_mode: &effective_pm,
                    session_grants: &st.session_grants,
                    declared_risk,
                    requires_external_path_permission: external_path_permission,
                    plan_safe_actions: plan_safe_actions.as_deref(),
                });
            Ok(json!({
                "decision": decision,
                "risk": PermissionManager::tool_risk_with_declared(tool_name, declared_risk),
                "externalPathPermission": external_path_permission
            }))
        }
        "permissions.resolve" => {
            let request_id = params
                .get("requestId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "requestId required", "INVALID_PARAMS"))?;
            let decision_raw = params
                .get("decision")
                .and_then(|v| v.as_str())
                .unwrap_or("deny");
            let decision = match decision_raw {
                "allow-once" => PermissionDecision::AllowOnce,
                "allow-session" => PermissionDecision::AllowSession,
                _ => PermissionDecision::Deny,
            };
            let mut st = state.lock().await;
            st.resolve_permission(request_id, decision)
                .map_err(|code| {
                    let c = if code == "NOT_FOUND" { 1007 } else { 1000 };
                    rpc_err(c, code.clone(), &code)
                })?;
            Ok(json!({ "ok": true }))
        }
        "permissions.listSessionGrants" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let st = state.lock().await;
            Ok(json!({
                "grants": st.session_grants.get(session_id).cloned().unwrap_or_default()
            }))
        }
        "permissions.clearSessionGrants" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let mut st = state.lock().await;
            st.session_grants.remove(session_id);
            Ok(json!({ "ok": true }))
        }
        "permissions.pending" => {
            // Pending requests are Host state (D374/D375): a client that
            // attaches after `permissions.request` was emitted reads the open
            // set here and answers through the unchanged `permissions.resolve`.
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            Ok(json!({ "requests": st.permissions.pending_requests(session_id) }))
        }
        "mcp.list" => {
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let servers = st
                .mcp_servers
                .list(level, project_path.as_deref())
                .map_err(scope_err)?;
            Ok(json!({ "servers": servers, "statuses": [] }))
        }
        "mcp.active" => {
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            let servers = st.mcp_servers.active_for(project_path).map_err(scope_err)?;
            Ok(json!({ "servers": servers, "statuses": [] }))
        }
        "mcp.upsert" => {
            let input: crate::mcp_servers::McpServerInput =
                serde_json::from_value(params.get("server").cloned().unwrap_or(params.clone()))
                    .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            let server = st.mcp_servers.upsert(input).map_err(scope_err)?;
            Ok(json!({ "server": server }))
        }
        "mcp.remove" => {
            let id = require_id(&params)?;
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let ok = st
                .mcp_servers
                .remove(&id, Some(level), project_path.as_deref())
                .map_err(scope_err)?;
            Ok(json!({ "ok": ok }))
        }
        "mcp.setEnabled" => {
            let id = require_id(&params)?;
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let server = st
                .mcp_servers
                .set_enabled(&id, enabled, Some(level), project_path.as_deref())
                .map_err(scope_err)?;
            Ok(json!({ "server": server }))
        }
        "mcp.setScope" => {
            let id = require_id(&params)?;
            let scope = parse_scope(&params)?;
            let mut st = state.lock().await;
            let server = st.mcp_servers.set_scope(&id, scope).map_err(scope_err)?;
            Ok(json!({ "server": server }))
        }
        "mcp.transfer" => {
            let id = require_id(&params)?;
            let from = parse_capability_target(&params, "from")?;
            let to = parse_capability_target(&params, "to")?;
            let mut st = state.lock().await;
            let server = st
                .mcp_servers
                .transfer(&id, &from, &to)
                .map_err(scope_err)?;
            Ok(json!({ "server": server }))
        }
        "skills.list" => {
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let skills = st
                .user_skills
                .list(level, project_path.as_deref())
                .map_err(skill_err)?;
            Ok(json!({ "skills": skills }))
        }
        "skills.active" => {
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            let skills = st.user_skills.active_for(project_path).map_err(skill_err)?;
            Ok(json!({ "skills": skills }))
        }
        "skills.disabledBuiltins" => {
            let st = state.lock().await;
            Ok(json!({ "disabled": st.user_skills.disabled_builtins() }))
        }
        "skills.setBuiltinEnabled" => {
            let id = require_id(&params)?;
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut st = state.lock().await;
            let id = st
                .user_skills
                .set_builtin_enabled(&id, enabled)
                .map_err(skill_err)?;
            Ok(json!({ "id": id, "enabled": enabled }))
        }
        "skills.create" => {
            let input = parse_skill_input(&params)?;
            let mut st = state.lock().await;
            let skill = st.user_skills.create(input).map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.import" => {
            let source = params
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?
                .to_string();
            let input = parse_skill_input(&params)?;
            let mut st = state.lock().await;
            let skill = st.user_skills.import(&source, input).map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.update" => {
            let id = require_id(&params)?;
            let input = parse_skill_input(&params)?;
            let mut st = state.lock().await;
            let skill = st.user_skills.update(&id, input).map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.read" => {
            let id = require_id(&params)?;
            let level = params
                .get("level")
                .and_then(Value::as_str)
                .map(|value| CapabilityLevel::parse(Some(value)))
                .transpose()
                .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            match st
                .user_skills
                .read(&id, level, project_path)
                .map_err(skill_err)?
            {
                Some((skill, body)) => Ok(json!({ "skill": skill, "body": body })),
                None => Ok(json!({ "skill": null, "body": null })),
            }
        }
        "skills.remove" => {
            let id = require_id(&params)?;
            let level = params
                .get("level")
                .and_then(Value::as_str)
                .map(|value| CapabilityLevel::parse(Some(value)))
                .transpose()
                .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            let ok = st
                .user_skills
                .remove(&id, level, project_path)
                .map_err(skill_err)?;
            Ok(json!({ "ok": ok }))
        }
        "skills.setEnabled" => {
            let id = require_id(&params)?;
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let skill = st
                .user_skills
                .set_enabled(&id, enabled, Some(level), project_path.as_deref())
                .map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.setScope" => {
            let id = require_id(&params)?;
            let scope = parse_scope(&params)?;
            let mut st = state.lock().await;
            let skill = st.user_skills.set_scope(&id, scope).map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.transfer" => {
            let id = require_id(&params)?;
            let from = parse_capability_target(&params, "from")?;
            let to = parse_capability_target(&params, "to")?;
            let mut st = state.lock().await;
            let skill = st
                .user_skills
                .transfer(&id, &from, &to)
                .map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "agents.list" => {
            let mut st = state.lock().await;
            Ok(json!({ "subagents": st.user_subagents.list().map_err(subagent_err)? }))
        }
        "agents.active" => {
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            Ok(
                json!({ "subagents": st.user_subagents.active_for(project_path).map_err(subagent_err)? }),
            )
        }
        "agents.create" => {
            let input = parse_subagent_input(&params)?;
            let mut st = state.lock().await;
            let subagent = st.user_subagents.create(input).map_err(subagent_err)?;
            Ok(json!({ "subagent": subagent }))
        }
        "agents.update" => {
            let id = require_id(&params)?;
            let input = parse_subagent_input(&params)?;
            let mut st = state.lock().await;
            let subagent = st.user_subagents.update(&id, input).map_err(subagent_err)?;
            Ok(json!({ "subagent": subagent }))
        }
        "agents.read" => {
            let id = require_id(&params)?;
            let mut st = state.lock().await;
            match st.user_subagents.read(&id).map_err(subagent_err)? {
                Some((subagent, body)) => Ok(json!({ "subagent": subagent, "body": body })),
                None => Ok(json!({ "subagent": null, "body": null })),
            }
        }
        "agents.remove" => {
            let id = require_id(&params)?;
            let mut st = state.lock().await;
            let ok = st.user_subagents.remove(&id).map_err(subagent_err)?;
            Ok(json!({ "ok": ok }))
        }
        "agents.setEnabled" => {
            let id = require_id(&params)?;
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut st = state.lock().await;
            let subagent = st
                .user_subagents
                .set_enabled(&id, enabled)
                .map_err(subagent_err)?;
            Ok(json!({ "subagent": subagent }))
        }
        "agents.setScope" => {
            let id = require_id(&params)?;
            let scope = parse_scope(&params)?;
            let mut st = state.lock().await;
            let subagent = st
                .user_subagents
                .set_scope(&id, scope)
                .map_err(subagent_err)?;
            Ok(json!({ "subagent": subagent }))
        }
        "agents.disabledBuiltins" => {
            let st = state.lock().await;
            Ok(json!({ "disabled": st.user_subagents.disabled_builtins() }))
        }
        "agents.setBuiltinEnabled" => {
            let id = require_id(&params)?;
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut st = state.lock().await;
            let id = st
                .user_subagents
                .set_builtin_enabled(&id, enabled)
                .map_err(subagent_err)?;
            Ok(json!({ "id": id, "enabled": enabled }))
        }
        "network.configureSystemProxyRelay" => {
            let url = params
                .get("url")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "url required", "INVALID_PARAMS"))?;
            crate::network_proxy::set_system_proxy_relay(url)
                .map_err(|message| rpc_err(1002, message, "INVALID_PARAMS"))?;
            Ok(json!({ "ok": true }))
        }
        "app.getOnboarding" => {
            let st = state.lock().await;
            let settings = st
                .db
                .get_setting("app")
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .unwrap_or_else(|| json!({}));
            let dismissed = settings
                .get("onboardingDismissed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let providers = providers::list_providers(&st.db, &st.secrets, true)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let has_provider = !providers.is_empty();
            let has_secret = providers.iter().any(|p| p.has_secret);
            let has_project = st.workspace.get().is_some();
            let session_count = sessions::session_count(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let has_session = session_count > 0;
            let steps = vec![
                json!({"id":"provider","title":"Add a model provider","done": has_provider, "action":"settings.providers"}),
                json!({"id":"secret","title":"Save your API key","done": has_secret, "action":"settings.providers"}),
                json!({"id":"project","title":"Open a project folder","done": has_project, "action":"project.open"}),
                json!({"id":"prompt","title":"Send your first prompt","done": has_session, "action":"chat.focus"}),
                json!({"id":"plugin","title":"Load a development plugin (optional)","done": !st.plugins.list().is_empty(), "action":"plugins.open"}),
            ];
            let critical_incomplete = !has_provider || !has_secret || !has_session;
            Ok(json!({
                "showChecklist": critical_incomplete && !dismissed,
                "steps": steps
            }))
        }
        "audit.append" => {
            let kind = params
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("custom");
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let payload = params.get("payload").cloned().unwrap_or(json!({}));
            let st = state.lock().await;
            audit::append(&st.db, kind, session_id, payload)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        _ => Err(rpc_err(
            -32601,
            format!("method not found: {method}"),
            "NOT_FOUND",
        )),
    }
}
