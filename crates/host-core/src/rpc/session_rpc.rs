// RPC handlers for the session.* domain, extracted from rpc/mod.rs
// so the main dispatch match stays readable. Behaviour is unchanged.

use std::sync::Arc;
use std::time::Instant;

use serde_json::Value;
use tokio::sync::Mutex;

use super::*;
use crate::state::AppState;

/// A4 probe: set PI_RPC_LOCK_TIMING=1 to log the lock wait and the locked
/// work for `session.get` to stderr. Disabled by default; the reply is
/// unchanged, so the probe is safe to leave in production builds.
fn lock_timing_enabled() -> bool {
    matches!(std::env::var("PI_RPC_LOCK_TIMING"), Ok(value) if !value.is_empty() && value != "0")
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        method if method.starts_with("session.collaboration.") => {
            let st = state.lock().await;
            crate::session_collaboration::handle(&st.db, method, &params)
                .map_err(session_collaboration_rpc_err)
        }
        "session.list" => {
            let st = state.lock().await;
            let sessions = sessions::list_sessions(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let sessions = sessions
                .into_iter()
                .map(|summary| remote_tools::session_value(&st.db, summary))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(json!({ "sessions": sessions }))
        }
        "session.create" => {
            let thinking_level = thinking_level_param(&params)?;
            let fast_mode = fast_mode_param(&params)?.unwrap_or(false);
            let permission_parent = permission_parent_param(&params)?;
            // ADR 0329: an isolated session gets its own git worktree.
            let isolated = params
                .get("isolated")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let isolated_project = if isolated {
                Some(
                    params
                        .get("projectPath")
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                        .ok_or_else(|| {
                            rpc_err(
                                1002,
                                "an isolated session needs a projectPath",
                                "INVALID_PARAMS",
                            )
                        })?,
                )
            } else {
                None
            };
            let st = state.lock().await;
            if let Some(project) = isolated_project.as_deref() {
                worktree_rpc::ensure_local_project(&st.db, project)?;
            }
            let permission_mode = if let Some(parent_id) = permission_parent {
                Some(
                    sessions::session_permission_mode(&st.db, &parent_id)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                        .ok_or_else(|| rpc_err(1007, "parent session not found", "NOT_FOUND"))?,
                )
            } else {
                None
            };
            let session = sessions::create_session_with_options(
                &st.db,
                sessions::SessionCreateOptions {
                    title: params
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    mode: params
                        .get("mode")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    provider_id: params
                        .get("providerId")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    model_id: params
                        .get("modelId")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    project_path: params
                        .get("projectPath")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    thinking_level,
                    permission_mode,
                    fast_mode,
                    agent_engine: agent_engine_param(&params)?,
                },
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let Some(project) = isolated_project else {
                let session = remote_tools::decorate_session(
                    &st.db,
                    serde_json::to_value(session)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
                )?;
                return Ok(json!({ "session": session }));
            };
            drop(st);
            let created = worktree_rpc::isolate_new_session(&state, &session.id, &project).await?;
            let st = state.lock().await;
            let session = sessions::session_summary(&st.db, &session.id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .ok_or_else(|| rpc_err(1007, "session not found", "NOT_FOUND"))?;
            let session = remote_tools::session_value(&st.db, session)?;
            Ok(json!({ "session": session, "worktree": created }))
        }
        "session.fork" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let title = params.get("title").and_then(|v| v.as_str());
            let through_message_id = params.get("throughMessageId").and_then(|v| v.as_str());
            let side_chat = params
                .get("sideChat")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let side_chat_excerpt = params.get("sideChatExcerpt").and_then(|v| v.as_str());
            let st = state.lock().await;
            let fork = if side_chat || side_chat_excerpt.is_some() {
                sessions::fork_side_chat(
                    &st.db,
                    session_id,
                    title,
                    through_message_id,
                    side_chat_excerpt,
                )
            } else {
                sessions::fork_session_through(&st.db, session_id, title, through_message_id)
            };
            let session = match fork.map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))? {
                sessions::ForkSessionResult::Created(session) => session,
                sessions::ForkSessionResult::NotFound => {
                    return Err(rpc_err(1007, "session not found", "NOT_FOUND"))
                }
                sessions::ForkSessionResult::Busy => {
                    return Err(rpc_err(1008, "session is running", "CONFLICT"))
                }
            };
            let session = remote_tools::decorate_session(
                &st.db,
                serde_json::to_value(session)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
            )?;
            Ok(json!({ "session": session }))
        }
        "session.promoteSideChat" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let updated = sessions::promote_side_chat(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let exists: bool = st.db.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1 AND side_chat_parent_id IS NOT NULL)",
                [session_id],
                |row| row.get(0),
            ).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            if !updated && !exists {
                return Err(rpc_err(1007, "side chat not found", "NOT_FOUND"));
            }
            Ok(json!({ "ok": true }))
        }
        "session.moveProject" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let project_path = params
                .get("projectPath")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1002, "projectPath required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            // An isolated session's worktree belongs to its project's repository.
            let isolated = crate::session_worktrees::registry::for_owner(&st.db, session_id, None)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .is_some();
            if isolated {
                return Err(worktree_rpc::to_rpc(
                    crate::session_worktrees::WorktreeError::new(
                        "WORKTREE_MOVE_UNSUPPORTED",
                        "an isolated session cannot move to another project",
                    ),
                ));
            }
            let session = match sessions::move_session_project(&st.db, session_id, project_path)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            {
                sessions::MoveSessionProjectResult::Moved(session) => session,
                sessions::MoveSessionProjectResult::NotFound => {
                    return Err(rpc_err(1007, "session not found", "NOT_FOUND"))
                }
                sessions::MoveSessionProjectResult::Busy => {
                    return Err(rpc_err(1008, "session is running", "CONFLICT"))
                }
            };
            let session = remote_tools::decorate_session(
                &st.db,
                serde_json::to_value(session)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
            )?;
            Ok(json!({ "session": session }))
        }
        "session.get" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let message_before = params.get("messageBefore").and_then(|v| v.as_i64());
            let message_around = params
                .get("messageAround")
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            let message_limit = params.get("messageLimit").and_then(|v| v.as_i64());
            if message_before.is_some_and(|value| value < 0)
                || message_limit.is_some_and(|value| value <= 0)
                || (message_around.is_some()
                    && (message_before.is_some() || message_limit.is_none()))
            {
                return Err(rpc_err(
                    1002,
                    "session read window must use non-negative messageBefore and positive messageLimit",
                    "INVALID_PARAMS",
                ));
            }
            let content_limit = params
                .get("contentLimit")
                .and_then(|v| v.as_u64())
                .map(|limit| limit.min(256 * 1024) as usize);
            if params
                .get("contentLimit")
                .and_then(|value| value.as_u64())
                .is_some_and(|value| value == 0)
            {
                return Err(rpc_err(
                    1002,
                    "session contentLimit must be positive",
                    "INVALID_PARAMS",
                ));
            }
            let lock_started = Instant::now();
            let st = state.lock().await;
            let locked_at = Instant::now();
            let session = sessions::get_session_with_options(
                &st.db,
                id,
                sessions::SessionReadOptions {
                    message_around,
                    message_before,
                    message_limit,
                    content_limit,
                },
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let read_at = Instant::now();
            let session = remote_tools::decorate_session(
                &st.db,
                serde_json::to_value(session)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
            )?;
            if lock_timing_enabled() {
                eprintln!(
                    "pi.rpc.lock_timing method=session.get wait_ms={:.3} read_ms={:.3} decorate_ms={:.3} total_ms={:.3}",
                    (locked_at - lock_started).as_secs_f64() * 1000.0,
                    (read_at - locked_at).as_secs_f64() * 1000.0,
                    read_at.elapsed().as_secs_f64() * 1000.0,
                    lock_started.elapsed().as_secs_f64() * 1000.0,
                );
            }
            Ok(json!({ "session": session }))
        }
        "session.configure" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let mode = params
                .get("mode")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "mode required", "INVALID_PARAMS"))?;
            let thinking_level = thinking_level_param(&params)?;
            let fast_mode = fast_mode_param(&params)?;
            let agent_engine = agent_engine_param(&params)?;
            let st = state.lock().await;
            let session = sessions::configure_session_with_fast_mode(
                &st.db,
                id,
                mode,
                params.get("providerId").and_then(|v| v.as_str()),
                params.get("modelId").and_then(|v| v.as_str()),
                thinking_level.as_deref(),
                params.get("permissionMode").and_then(|v| v.as_str()),
                fast_mode,
                agent_engine.as_deref(),
            )
            .map_err(|e| {
                let message = e.to_string();
                if message.starts_with("PLAN_") {
                    plan_rpc_err(message)
                } else {
                    rpc_err(1002, message, "INVALID_PARAMS")
                }
            })?
            .ok_or_else(|| rpc_err(1007, "session not found", "NOT_FOUND"))?;
            let session = remote_tools::decorate_session(
                &st.db,
                serde_json::to_value(session)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
            )?;
            Ok(json!({ "session": session }))
        }
        "session.delete" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            // Reserve while holding the host mutex. This is atomic with turn
            // admission below: either the turn is already running and delete
            // is rejected, or the reservation wins and new turns are refused
            // until worktree cleanup and the row delete have completed.
            {
                let mut st = state.lock().await;
                if sessions::session_has_running_turn(&st.db, id)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                {
                    return Err(rpc_err(
                        1008,
                        "AGENT_BUSY: cannot delete a session while a turn is running",
                        "AGENT_BUSY",
                    ));
                }
                if !st.reserve_session_deletion(id) {
                    return Err(rpc_err(
                        1008,
                        "SESSION_DELETE_IN_PROGRESS: this session is already being deleted",
                        "SESSION_DELETE_IN_PROGRESS",
                    ));
                }
            }
            // Delete = discard for isolated sessions (ADR 0329); a git failure
            // keeps the session.
            if let Err(error) = worktree_rpc::remove_before_delete(&state, id).await {
                state.lock().await.release_session_deletion(id);
                return Err(error);
            }
            let mut st = state.lock().await;
            let delete_result = sessions::delete_session(&st.db, id);
            // Always release before returning an error. Keep the reservation
            // while deleting transcript files as part of the same operation.
            st.release_session_deletion(id);
            let ok = delete_result.map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            if ok {
                drop_session_side_data(&st, id);
            }
            drop(st);
            worktree_rpc::spawn_orphan_cleanup(&state);
            Ok(json!({ "ok": ok }))
        }
        "session.rename" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let title = params
                .get("title")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "title required", "INVALID_PARAMS"))?;
            let title = sessions::normalize_session_title(title)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let ok = sessions::rename_session(&st.db, id, &title)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": ok }))
        }
        "session.deriveTitle" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let title = params
                .get("title")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "title required", "INVALID_PARAMS"))?;
            let title = sessions::normalize_session_title(title)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let updated = sessions::derive_session_title(&st.db, id, &title)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "updated": updated }))
        }
        "session.appendMessage" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let message: UiMessage = serde_json::from_value(
                params
                    .get("message")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "message required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let st = state.lock().await;
            let inserted_user_message_id = sessions::append_message_with_receipt(
                &st.db,
                session_id,
                &message,
                turn_id.as_deref(),
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true, "insertedUserMessageId": inserted_user_message_id }))
        }
        "session.saveInflightMessage" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let message: UiMessage = serde_json::from_value(
                params
                    .get("message")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "message required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let st = state.lock().await;
            let saved =
                sessions::save_inflight_message(&st.db, session_id, turn_id.as_deref(), &message)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true, "saved": saved }))
        }
        "session.recoverInflightMessages" => {
            let st = state.lock().await;
            let recovered = sessions::recover_inflight_messages(&st.db, true)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true, "count": recovered.len() }))
        }
        "session.appendCompaction" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let compaction: CompactionRecord = serde_json::from_value(
                params
                    .get("compaction")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "compaction required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            sessions::append_compaction(&st.db, session_id, &compaction)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        "session.replaceMessages" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let messages: Vec<UiMessage> = serde_json::from_value(
                params
                    .get("messages")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "messages required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            sessions::replace_messages(&st.db, session_id, &messages)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        "session.deleteMessage" | "session.retractPendingPrompt" => {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let target_key = if method == "session.deleteMessage" {
                "messageId"
            } else {
                "userMessageId"
            };
            let target_id = params
                .get(target_key)
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, format!("{target_key} required"), "INVALID_PARAMS"))?;
            let turn_id = match params.get("turnId") {
                None | Some(Value::Null) => None,
                Some(Value::String(id)) if !id.trim().is_empty() => Some(id.as_str()),
                Some(_) => {
                    return Err(rpc_err(
                        1002,
                        "turnId must be a nonempty string",
                        "INVALID_PARAMS",
                    ))
                }
            };
            let st = state.lock().await;
            let result = if method == "session.deleteMessage" {
                sessions::delete_message(&st.db, session_id, target_id)
                    .and_then(|result| Ok(serde_json::to_value(result)?))
            } else {
                sessions::retract_pending_prompt(&st.db, session_id, target_id, turn_id)
                    .and_then(|result| Ok(serde_json::to_value(result)?))
            };
            result.map_err(|error| {
                let message = error.to_string();
                let code = if message.starts_with("NOT_FOUND") {
                    "NOT_FOUND"
                } else if message.starts_with("TURN_RUNNING") {
                    "TURN_RUNNING"
                } else if message.starts_with("PERMISSION_DENIED") {
                    "PERMISSION_DENIED"
                } else {
                    "INTERNAL"
                };
                rpc_err(if code == "NOT_FOUND" { 1007 } else { 1000 }, message, code)
            })
        }
        "session.truncateFrom" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let from_message_id = params
                .get("fromMessageId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|id| !id.is_empty());
            let truncate_before = params.get("truncateBefore").and_then(|v| v.as_i64());
            let st = state.lock().await;
            let truncated =
                sessions::truncate_from(&st.db, session_id, from_message_id, truncate_before)
                    .map_err(|e| {
                        let message = e.to_string();
                        if message.starts_with("NOT_FOUND") {
                            rpc_err(1007, message, "NOT_FOUND")
                        } else if message.starts_with("INVALID_PARAMS") {
                            rpc_err(1002, message, "INVALID_PARAMS")
                        } else {
                            rpc_err(1000, message, "INTERNAL")
                        }
                    })?;
            serde_json::to_value(truncated).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
        }
        "session.saveRevision" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let root_user_id = params
                .get("rootUserId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "rootUserId required", "INVALID_PARAMS"))?;
            let messages: Vec<UiMessage> = serde_json::from_value(
                params
                    .get("messages")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "messages required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let make_active = params
                .get("makeActive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let st = state.lock().await;
            // An explicit index refreshes that revision's payload in place
            // (the branch grew since it was archived); otherwise a new index.
            let revision = match params.get("revisionIndex").and_then(|v| v.as_i64()) {
                Some(revision_index) => sessions::refresh_message_revision(
                    &st.db,
                    session_id,
                    root_user_id,
                    revision_index,
                    &messages,
                ),
                None => sessions::save_message_revision(
                    &st.db,
                    session_id,
                    root_user_id,
                    &messages,
                    make_active,
                ),
            }
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "revision": revision }))
        }
        "session.saveActiveRevision" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let saved = sessions::save_active_branch_revision(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "saved": saved }))
        }
        "session.listRevisions" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let root_user_id = params
                .get("rootUserId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "rootUserId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let revisions = sessions::list_message_revisions(&st.db, session_id, root_user_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "revisions": revisions }))
        }
        "session.activateRevision" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let root_user_id = params
                .get("rootUserId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "rootUserId required", "INVALID_PARAMS"))?;
            let revision_index = params
                .get("revisionIndex")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| rpc_err(1002, "revisionIndex required", "INVALID_PARAMS"))?;
            let prefix: Vec<UiMessage> =
                serde_json::from_value(params.get("prefix").cloned().unwrap_or_else(|| json!([])))
                    .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let require_canonical = match params.get("requireCanonicalPrefix") {
                None => false,
                Some(Value::Bool(required)) => *required,
                Some(_) => {
                    return Err(rpc_err(
                        1002,
                        "requireCanonicalPrefix must be a boolean",
                        "INVALID_PARAMS",
                    ))
                }
            };
            let messages = if require_canonical {
                sessions::activate_message_revision_canonical(
                    &st.db,
                    session_id,
                    root_user_id,
                    revision_index,
                )
            } else {
                sessions::activate_message_revision(
                    &st.db,
                    session_id,
                    root_user_id,
                    revision_index,
                    &prefix,
                )
            }
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "messages": messages }))
        }
        "session.getScratchPath" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let path = scratch::session_dir(&st.data_dir, session_id)
                .ok_or_else(|| rpc_err(1002, "invalid session id", "INVALID_PARAMS"))?;
            Ok(json!({ "path": path.to_string_lossy() }))
        }
        "session.import" => {
            let summary: sessions::SessionSummary = serde_json::from_value(
                params
                    .get("session")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "session required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let messages: Vec<UiMessage> = serde_json::from_value(
                params
                    .get("messages")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "messages required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let imported = sessions::import_session(&st.db, &summary, &messages)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true, "imported": imported, "skipped": !imported }))
        }
        "session.beginTurn" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            if st.session_deletion_reserved(session_id) {
                return Err(rpc_err(
                    1008,
                    "AGENT_BUSY: this session is being deleted",
                    "AGENT_BUSY",
                ));
            }
            let provider = params.get("providerId").and_then(Value::as_str);
            let model = params.get("modelId").and_then(Value::as_str);
            let turn_id = match params.get("sessionMessageId").and_then(Value::as_str) {
                Some(message_id) => crate::session_collaboration::begin_turn(
                    &st.db, session_id, message_id, provider, model,
                ),
                None => sessions::begin_turn(&st.db, session_id, provider, model),
            }
            .map_err(session_collaboration_rpc_err)?;
            Ok(json!({ "turnId": turn_id }))
        }
        "session.recordUsage" => {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let usage = params
                .get("usage")
                .ok_or_else(|| rpc_err(1002, "usage required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let recorded = sessions::record_usage(&st.db, session_id, turn_id, usage)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "ok": recorded }))
        }
        "session.endTurn" => {
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let status = params
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("completed");
            let st = state.lock().await;
            let result = sessions::end_turn_settling(
                &st.db,
                turn_id,
                status,
                params.get("errorCode").and_then(|v| v.as_str()),
                params.get("usage"),
                params
                    .get("createNotification")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true),
                params
                    .get("recoverInflight")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let mut response = json!({ "ok": result.updated });
            if let Some(notification) = result.notification {
                response["notification"] = json!(notification);
            }
            if let Some(recovered) = result.recovered {
                response["recovered"] = json!(recovered);
            }
            Ok(response)
        }
        "session.queuePush" => {
            let input: turn_queue::QueuedTurnInput = serde_json::from_value(params.clone())
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let entry = turn_queue::push(&st.db, input).map_err(|e| {
                let message = e.to_string();
                if message == "QUEUE_FULL" {
                    rpc_err(1008, message, "AGENT_BUSY")
                } else if message == "IDEMPOTENCY_CONFLICT" {
                    rpc_err(1008, message, "IDEMPOTENCY_CONFLICT")
                } else if message.starts_with("session not found") {
                    rpc_err(1007, message, "SESSION_NOT_FOUND")
                } else {
                    rpc_err(1000, message, "INTERNAL")
                }
            })?;
            Ok(json!({ "entry": entry }))
        }
        "session.queueList" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            let entries = turn_queue::list(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "entries": entries }))
        }
        "session.queueRemove" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let removed = turn_queue::remove(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "removed": removed }))
        }
        "session.queuePrioritize" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let entry = turn_queue::prioritize(&st.db, id)
                .map_err(|e| {
                    let message = e.to_string();
                    if message == "ALREADY_PRIORITIZED" {
                        rpc_err(1008, message, "CONFLICT")
                    } else {
                        rpc_err(1000, message, "INTERNAL")
                    }
                })?
                .ok_or_else(|| rpc_err(1007, "queue entry not found", "NOT_FOUND"))?;
            Ok(json!({ "entry": entry }))
        }
        "session.queueReorder" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let direction = params
                .get("direction")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "direction required", "INVALID_PARAMS"))?;
            let direction = match direction {
                "up" => turn_queue::ReorderDirection::Up,
                "down" => turn_queue::ReorderDirection::Down,
                other => {
                    return Err(rpc_err(
                        1002,
                        format!("unknown direction: {other}"),
                        "INVALID_PARAMS",
                    ))
                }
            };
            let st = state.lock().await;
            let moved = turn_queue::reorder(&st.db, id, direction)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "moved": moved }))
        }
        "session.usageCost" => {
            let session_id = params
                .get("sessionId")
                .and_then(|value| value.as_str())
                .filter(|id| !id.is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            sessions::session_usage_cost(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
        }
        _ => Err(rpc_err(
            1002,
            format!("unknown session rpc method: {method}"),
            "INVALID_PARAMS",
        )),
    }
}
