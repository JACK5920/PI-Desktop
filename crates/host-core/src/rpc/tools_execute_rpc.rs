// RPC handler for `tools.execute`, extracted from rpc/mod.rs so the main
// dispatch match stays readable. Behaviour is unchanged.

use std::sync::Arc;

use serde_json::Value;
use tokio::sync::{mpsc, Mutex};

use super::*;
use crate::state::AppState;
use crate::tools::{self, ToolsExecuteParams};

pub(super) async fn execute(
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value, JsonRpcError> {
    let call_started = std::time::Instant::now();
    let p: ToolsExecuteParams = serde_json::from_value(params.clone())
        .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
    let _pending_file_call = if let Some(ticket) = p.file_batch_ticket.as_deref() {
        Some(
            state
                .lock()
                .await
                .tool_budget
                .begin_file_call(
                    ticket,
                    &p.session_id,
                    p.delegation_id.as_deref(),
                    &p.tool_call_id,
                    &p.tool_name,
                    &p.args,
                )
                .map_err(|e| rpc_err(1002, e, "INVALID_PARAMS"))?,
        )
    } else {
        None
    };
    let execution_timeout_ms = tools::effective_timeout_ms(&p.tool_name, p.timeout_ms);

    let remote_workspace = {
        let st = state.lock().await;
        // A session the store does not have keeps the local tool path
        // and its tool-level failure instead of becoming an RPC error.
        remote_tools::session_remote_workspace_optional(&st, &p.session_id)?
    };
    let command_shell_id = if p.tool_name == "Bash" && remote_workspace.is_none() {
        let catalog = {
            let st = state.lock().await;
            command_shell_catalog(&st)?
        };
        let effective_id = catalog.effective.as_ref().map(|shell| shell.id.clone());
        let shell_id = effective_id
            .clone()
            .or_else(|| Some(catalog.configured_id.clone()));
        let Some(effective) = catalog.effective.as_ref() else {
            let result = shell_failure_result(
                &p,
                "SHELL_NOT_FOUND",
                tools::shell::SHELL_MISSING_GUIDANCE,
                shell_id,
                call_started,
            );
            return serde_json::to_value(result)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
        };
        let Some(expected) = p.expected_command_shell_id.as_deref() else {
            let result = shell_failure_result(
                &p,
                "COMMAND_SHELL_CHANGED",
                "expectedCommandShellId is required for Bash execution",
                Some(effective.id.clone()),
                call_started,
            );
            return serde_json::to_value(result)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
        };
        let expected_dialect = p.expected_command_shell_dialect.as_deref();
        if expected_dialect != Some(effective.dialect.as_str()) || expected != effective.id {
            let result = shell_changed_result(
                &p,
                expected,
                expected_dialect,
                Some(effective.id.clone()),
                Some(effective.dialect.as_str()),
                call_started,
            );
            return serde_json::to_value(result)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
        }
        effective_id
    } else {
        None
    };

    let durable_mode = {
        let st = state.lock().await;
        if st.shutting_down {
            return Err(rpc_err(1001, "host is shutting down", "HOST_SHUTTING_DOWN"));
        }
        sessions::session_mode(&st.db, &p.session_id)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            .ok_or_else(|| rpc_err(1007, "session not found", "SESSION_NOT_FOUND"))?
    };

    // Steering has a separate pre-dispatch admission token. It can
    // invalidate a call waiting for permission or execution capacity,
    // but cannot cancel work after the atomic claim below.
    let mut admission_key = tool_control::key(&params, &p);
    let mut skipped = state
        .lock()
        .await
        .tool_admissions
        .register(&mut admission_key);

    // Register before permission evaluation so tools.abort can cancel
    // an approval wait even when the tool does not own a process.
    // Bash and image generation retain their existing process registry;
    // all other calls use a typed registry to avoid cross-tool ID reuse.
    let cancellation_receiver = if matches!(p.tool_name.as_str(), "Bash" | "GenerateImages") {
        // Background Bash tasks are detached from the turn and must
        // outlive a later Stop request.
        if remote_workspace.is_none() && p.tool_name == "Bash" && p.run_in_background {
            None
        } else {
            let mut st = state.lock().await;
            match st.register_bash_cancellation(&p.session_id, &p.tool_call_id) {
                Ok(receiver) => Some(receiver),
                Err(error_code) => {
                    let result = shell_failure_result(
                        &p,
                        &error_code,
                        "another Bash call is already active for this tool call ID",
                        command_shell_id.clone(),
                        call_started,
                    );
                    return serde_json::to_value(result)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                }
            }
        }
    } else {
        let mut st = state.lock().await;
        match st.register_tool_cancellation(&p.session_id, &p.tool_call_id, &p.tool_name) {
            Ok(receiver) => Some(receiver),
            Err(error_code) => {
                return Err(rpc_err(1008, "tool already executing", &error_code));
            }
        }
    };

    let outcome: Result<Value, JsonRpcError> = async {
                if tool_cancellation_requested(&skipped) {
                    return Ok(tool_control::skipped(&p, call_started));
                }
                let (
                    auto_decision,
                    workspace_path,
                    scratch_path,
                    external_path_permission,
                    pending_rx,
                    request_opt,
                    permission_shell_id,
                ) = {
                    let mut st = state.lock().await;
                    if st.shutting_down {
                        return Err(rpc_err(1001, "host is shutting down", "HOST_SHUTTING_DOWN"));
                    }
                    // Resolve authorization from Host-owned session state.
                    // Goal's fixed Auto contract is applied here rather than
                    // by mutating the persisted session setting; an explicit
                    // delegate scope retains its existing precedence.
                    let session_pm = sessions::session_permission_mode(&st.db, &p.session_id)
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
                        &durable_mode,
                        session_pm.as_deref(),
                        default_pm.as_deref(),
                        p.permission_scope.as_deref(),
                    );
                    // Resolve the tool root from the persisted session instead of
                    // the mutable global workspace. This keeps background turns
                    // isolated when the renderer switches between project tabs.
                    // The session's project remains the containment root for all
                    // known sessions.
                    let ws = match crate::session_worktrees::delegate::tool_root(
                        &st.db,
                        &p.session_id,
                        p.delegation_id.as_deref(),
                    )
                    .map_err(worktree_rpc::to_rpc)?
                    {
                        Some(root) => Some(root.to_string_lossy().into_owned()),
                        None => resolve_tool_workspace_for_call(&st, &p.session_id, &p.args)?,
                    };
                    let scratch = scratch::session_dir(&st.data_dir, &p.session_id);
                    let contained_roots = local_contained_roots(
                        &st.data_dir,
                        &p.session_id,
                        remote_workspace.is_some(),
                    );
                    let external_path_permission = if remote_workspace.is_some() {
                        remote_tools::requires_external_permission(
                            ws.as_deref(),
                            &p.tool_name,
                            &p.args,
                        )
                    } else {
                        requires_external_path_permission(
                            ws.as_deref(),
                            &contained_roots,
                            &p.tool_name,
                            &p.args,
                        )
                    };
                    let mut auto = st
                        .permissions
                        .evaluate_auto_with_permission_mode_and_risk_and_path(
                            PermissionEvaluationParams {
                                session_id: &p.session_id,
                                tool_name: &p.tool_name,
                                mode: &durable_mode,
                                permission_mode: &effective_pm,
                                session_grants: &st.session_grants,
                                declared_risk: p.declared_risk.as_deref(),
                                requires_external_path_permission: external_path_permission,
                                plan_safe_actions: p.plan_safe_actions.as_deref(),
                            },
                        );
                    // Write/Edit targeting the session scratch dir (D114) or
                    // visualization dir (D671) never touch the user's project —
                    // skip the prompt only while those roots remain valid.
                    // Execution revalidates visualization roots and runs the
                    // symlink-aware path resolver; root identity is not cached.
                    // A contract mode's hard deny is never bypassed.
                    if auto.is_none()
                        && contained_write_auto_allowed(
                            remote_workspace.is_some(),
                            &durable_mode,
                            &contained_roots,
                            &p.tool_name,
                            &p.args,
                        )
                    {
                        auto = Some(PermissionDecision::AllowOnce);
                    }
                    if let Some(decision) = auto {
                        (
                            Some(decision),
                            ws,
                            scratch,
                            external_path_permission,
                            None,
                            None,
                            command_shell_id.clone(),
                        )
                    } else {
                        let reason = if external_path_permission {
                            "Accesses a path outside the session workspace"
                        } else {
                            match p.tool_name.as_str() {
                                "Write" | "Edit" => "Modifies files in your workspace",
                                "Bash" => "Runs a shell command in your workspace",
                                name if name.starts_with("mcp_") => {
                                    "MCP server tool requires approval"
                                }
                                name if name.starts_with("plugin_") => {
                                    "Plugin-provided tool requires approval"
                                }
                                _ => "High-risk tool requires approval",
                            }
                        };
                        let (req, rx) = st.permissions.create_request_with_risk_and_shell(
                            crate::permissions::PermissionRequestParams {
                                session_id: &p.session_id,
                                tool_call_id: &p.tool_call_id,
                                tool_name: &p.tool_name,
                                args_preview: p.args.clone(),
                                reason,
                                declared_risk: p.declared_risk.as_deref(),
                                command_shell_id: command_shell_id.as_deref(),
                            },
                        );
                        st.register_pending_permission(
                            &req.request_id,
                            &req.session_id,
                            &req.tool_call_id,
                        );
                        (
                            None,
                            ws,
                            scratch,
                            external_path_permission,
                            Some(rx),
                            Some(req),
                            command_shell_id.clone(),
                        )
                    }
                };

                let prompted = request_opt.is_some();
                let mut permission_cancellation = cancellation_receiver.clone();
                let mut cancelled = tool_cancellation_requested(&permission_cancellation);
                if cancelled {
                    let _ = cancel_pending_permission(&state, &p).await;
                }
                if !cancelled {
                    if let Some(req) = request_opt {
                        let mut permission_params = json!({
                            "requestId": req.request_id,
                            "sessionId": req.session_id,
                            "toolCallId": req.tool_call_id,
                            "toolName": req.tool_name,
                            "risk": req.risk,
                            "argsPreview": req.args_preview,
                            "reason": req.reason
                        });
                        if let Some(shell_id) = req.command_shell_id.as_deref() {
                            permission_params["commandShellId"] = json!(shell_id);
                        }
                        emit_notification(&tx, "permissions.request", permission_params).await;
                        tracing::info!(
                            request_id = %req.request_id,
                            tool = %req.tool_name,
                            command_shell_id = permission_shell_id.as_deref(),
                            "permission required"
                        );
                    }
                }

                let final_decision = if cancelled {
                    PermissionDecision::Deny
                } else if let Some(d) = auto_decision {
                    cancelled = tool_cancellation_requested(&permission_cancellation);
                    if cancelled {
                        let _ = cancel_pending_permission(&state, &p).await;
                        PermissionDecision::Deny
                    } else {
                        d
                    }
                } else if let Some(rx) = pending_rx {
                    tokio::select! {
                        _ = wait_for_tool_cancellation(&mut skipped) => {
                            let _ = cancel_pending_permission(&state, &p).await;
                            return Ok(tool_control::skipped(&p, call_started));
                        },
                        outcome = rx => match outcome {
                            Ok(d) => d,
                            _ => PermissionDecision::Deny,
                        },
                        _ = wait_for_tool_cancellation(&mut permission_cancellation) => {
                            let _ = cancel_pending_permission(&state, &p).await;
                            cancelled = true;
                            PermissionDecision::Deny
                        },
                    }
                } else {
                    PermissionDecision::Deny
                };
                cancelled = cancelled || tool_cancellation_requested(&permission_cancellation);
                if cancelled {
                    let _ = cancel_pending_permission(&state, &p).await;
                }
                // Everything up to here is approval: the auto-decision path costs
                // microseconds, the prompt path costs however long the user took.
                let permission_wait_ms = call_started.elapsed().as_millis() as u64;

                if matches!(final_decision, PermissionDecision::Deny) {
                    let _ = cancel_pending_permission(&state, &p).await;
                    let st = state.lock().await;
                    let mut denied_audit = json!({
                        "toolName": p.tool_name,
                        "toolCallId": p.tool_call_id,
                        "mode": durable_mode,
                        "externalPathPermission": external_path_permission,
                        "prompted": prompted,
                        "permissionWaitMs": permission_wait_ms,
                        "totalMs": call_started.elapsed().as_millis() as u64
                    });
                    if let Some(shell_id) = permission_shell_id.as_deref() {
                        denied_audit["commandShellId"] = json!(shell_id);
                    }
                    let _ = audit::append(
                        &st.db,
                        if cancelled {
                            "tool_aborted"
                        } else {
                            "tool_denied"
                        },
                        Some(&p.session_id),
                        denied_audit,
                    );
                    let error_code = if cancelled {
                        "TOOL_ABORTED"
                    } else if sessions::is_contract_mode(&durable_mode)
                        && !PermissionManager::plan_mode_allows(&p.tool_name)
                    {
                        match p.tool_name.as_str() {
                            "Write" => "WRITE_DISABLED_IN_PLAN",
                            "Edit" => "EDIT_DISABLED_IN_PLAN",
                            name if name.starts_with("plugin_") => "PLUGIN_DISABLED_IN_PLAN",
                            _ => "TOOL_DISABLED_IN_PLAN",
                        }
                    } else {
                        "TOOL_DENIED"
                    };
                    let mut denied_result = json!({
                        "toolCallId": p.tool_call_id,
                        "ok": false,
                        "isError": true,
                        "content": {
                            "error": if cancelled { "tool aborted" } else { "permission denied" },
                            "code": error_code
                        },
                        "durationMs": 0,
                        "denied": !cancelled,
                        "errorCode": error_code
                    });
                    if let Some(shell_id) = permission_shell_id.as_deref() {
                        denied_result["commandShellId"] = json!(shell_id);
                    }
                    return Ok(denied_result);
                }

                if matches!(final_decision, PermissionDecision::AllowSession) {
                    let mut st = state.lock().await;
                    st.session_grants
                        .entry(p.session_id.clone())
                        .or_default()
                        .push(p.tool_name.clone());
                }

                // Admission follows permission so approval waits do not occupy
                // execution capacity. Keep this permit through review, the
                // runner, and bookkeeping so every accepted call is bounded.
                // A subagent working in its own worktree (ADR 0329) is not
                // stopped while its session's worktree is held for a merge.
                let (tool_budget, own_worktree) = {
                    let st = state.lock().await;
                    let own = if remote_workspace.is_none()
                        && crate::file_resources::is_file_tool(&p.tool_name)
                    {
                        file_batches::verify_root(&st, &p, workspace_path.as_deref())?
                    } else {
                        matches!(
                            crate::session_worktrees::delegate::tool_root(
                                &st.db,
                                &p.session_id,
                                p.delegation_id.as_deref(),
                            ),
                            Ok(Some(_))
                        )
                    };
                    (st.tool_budget.clone(), own)
                };
                let file_resources = if remote_workspace.is_none()
                    && crate::file_resources::is_file_tool(&p.tool_name)
                {
                    let root = workspace_path.clone().map(PathBuf::from);
                    let roots = {
                        let st = state.lock().await;
                        local_contained_roots(&st.data_dir, &p.session_id, false)
                    };
                    let name = p.tool_name.clone();
                    let args = p.args.clone();
                    Some(
                        tokio::task::spawn_blocking(move || {
                            crate::file_resources::FileResources::resolve(
                                root.as_deref(),
                                &roots,
                                &name,
                                &args,
                                external_path_permission,
                            )
                        })
                        .await
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?,
                    )
                } else {
                    None
                };
                let mut admission_cancellation = cancellation_receiver.clone();
                let admitted = tokio::select! {
                    result = async {
                        if let Some(resources) = &file_resources {
                            tool_budget.acquire_files(&p.session_id, &p.tool_name, own_worktree,
                                resources.clone(), p.file_batch_ticket.clone()).await
                        } else if own_worktree {
                            tool_budget
                                .acquire_in_own_worktree(&p.session_id, &p.tool_name)
                                .await
                        } else {
                            tool_budget.acquire(&p.session_id, &p.tool_name).await
                        }
                    } => result,
                    _ = wait_for_tool_cancellation(&mut skipped) => {
                        let _ = cancel_pending_permission(&state, &p).await;
                        return Ok(tool_control::skipped(&p, call_started));
                    }
                    _ = wait_for_tool_cancellation(&mut admission_cancellation) => {
                        return serde_json::to_value(tool_aborted_result(&p, call_started))
                            .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"));
                    }
                };
                let tool_permit = match admitted {
                    Ok(permit) => Arc::new(permit),
                    Err(error) => {
                        tracing::warn!(
                            tool = %p.tool_name,
                            session_id = %p.session_id,
                            error_code = error.code(),
                            "tool admission rejected"
                        );
                        let mut result = json!({
                            "toolCallId": p.tool_call_id,
                            "ok": false,
                            "isError": true,
                            "content": {
                                "error": error.message(),
                                "code": error.code()
                            },
                            "durationMs": call_started.elapsed().as_millis() as u64,
                            "denied": false,
                            "errorCode": error.code()
                        });
                        if let Some(shell_id) = permission_shell_id.as_deref() {
                            result["commandShellId"] = json!(shell_id);
                        }
                        return Ok(result);
                    }
                };

                let ws_path = workspace_path.map(PathBuf::from);
                tracing::debug!(tool = %p.tool_name, admission_wait_ms = tool_permit.wait_ms,
                    initial_wait_reason = tool_permit.initial_wait_reason, "tool admitted");
                if let Some(resources) = &file_resources {
                    let roots = {
                        let st = state.lock().await;
                        file_batches::verify_root(
                            &st,
                            &p,
                            ws_path.as_deref().and_then(Path::to_str),
                        )?;
                        local_contained_roots(&st.data_dir, &p.session_id, false)
                    };
                    resources
                        .validate(
                            ws_path.as_deref(),
                            &roots,
                            &p.tool_name,
                            &p.args,
                            external_path_permission,
                        )
                        .map_err(|e| rpc_err(1000, e, "TOOL_FAILED"))?;
                }
                let (data_dir, hashline_store, worktree_env) = {
                    let st = state.lock().await;
                    (
                        st.data_dir.clone(),
                        st.hashline.clone(),
                        crate::session_worktrees::delegate::tool_env(
                            &st.db,
                            &p.session_id,
                            p.delegation_id.as_deref(),
                        ),
                    )
                };
                let hashline_ctx = tools::HashlineContext {
                    session_id: p.session_id.as_str(),
                    store: &hashline_store,
                };
                // Remote-workspace sessions get no visualization root (D671).
                let visualization_path = if remote_workspace.is_some() {
                    None
                } else {
                    visualizations::session_dir(&data_dir, &p.session_id)
                };
                let pending_review = if remote_workspace.is_some() {
                    None
                } else {
                    review::prepare_change(
                        &data_dir,
                        &p.session_id,
                        &p.tool_call_id,
                        ws_path.as_deref(),
                        &local_contained_roots(&data_dir, &p.session_id, false),
                        &p.tool_name,
                        &p.args,
                    )
                    .unwrap_or_else(|error| {
                        tracing::warn!(
                            session_id = %p.session_id,
                            tool_call_id = %p.tool_call_id,
                            error = %error,
                            "review snapshot preparation failed"
                        );
                        None
                    })
                };
                if tool_cancellation_requested(&cancellation_receiver) {
                    if let Some(pending) = pending_review {
                        review::discard_change(pending);
                    }
                    return serde_json::to_value(tool_aborted_result(&p, call_started))
                        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"));
                }
                let invalidated = !state.lock().await.tool_admissions.claim(&admission_key);
                if invalidated {
                    if let Some(pending) = pending_review {
                        review::discard_change(pending);
                    }
                    return Ok(tool_control::skipped(&p, call_started));
                }
                let mut bash_options = None;
                if p.tool_name == "Bash" && remote_workspace.is_none() {
                    let (shell_id, cancellation) = {
                        let st = state.lock().await;
                        let catalog = command_shell_catalog(&st)?;
                        let Some(effective) = catalog.effective.as_ref() else {
                            let result = shell_failure_result(
                                &p,
                                "SHELL_NOT_FOUND",
                                tools::shell::SHELL_MISSING_GUIDANCE,
                                Some(catalog.configured_id.clone()),
                                call_started,
                            );
                            return serde_json::to_value(result)
                                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                        };
                        let Some(expected) = p.expected_command_shell_id.as_deref() else {
                            let result = shell_failure_result(
                                &p,
                                "COMMAND_SHELL_CHANGED",
                                "expectedCommandShellId is required for Bash execution",
                                Some(effective.id.clone()),
                                call_started,
                            );
                            return serde_json::to_value(result)
                                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                        };
                        let expected_dialect = p.expected_command_shell_dialect.as_deref();
                        if expected_dialect != Some(effective.dialect.as_str())
                            || expected != effective.id
                        {
                            let result = shell_changed_result(
                                &p,
                                expected,
                                expected_dialect,
                                Some(effective.id.clone()),
                                Some(effective.dialect.as_str()),
                                call_started,
                            );
                            return serde_json::to_value(result)
                                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                        }
                        (effective.id.clone(), cancellation_receiver.clone())
                    };
                    bash_options = Some(tools::BashExecutionOptions {
                        session_id: p.session_id.clone(),
                        tool_call_id: p.tool_call_id.clone(),
                        command_shell_id: shell_id,
                        timeout_ms: execution_timeout_ms,
                        cancellation,
                        output_tx: Some(tx.clone()),
                        extra_env: worktree_env.clone(),
                        run_in_background: p.run_in_background,
                        app_state: Some(state.clone()),
                    });
                }

                let workspace_before = if p.tool_name == "Bash" && remote_workspace.is_none() {
                    ws_path.as_deref().and_then(|root| artifacts::snapshot_workspace(root).ok())
                } else { None };
                let mut result = if p.tool_name == "TodoWrite" {
                    // The checklist body owns its own trusted-transport checks,
                    // the atomic write, and the after-commit notification.
                    todos::execute_write(&state, &tx, &p, call_started).await?
                } else if tools::is_desktop_dispatched(&p.tool_name) {
                    // Plugin and MCP dispatch has its own bounded default, sized
                    // to outlast Electron's budgets; command-shell timeout
                    // semantics apply only to Bash.
                    execute_plugin_tool(
                        &state,
                        &tx,
                        &p,
                        tools::desktop_dispatch_timeout_ms(p.timeout_ms),
                        &durable_mode,
                    )
                    .await
                } else if scheduled_tools::recognizes(&p.tool_name) {
                    let st = state.lock().await;
                    scheduled_tools::execute(&st, &p)
                } else if let Some(remote) = remote_workspace.clone() {
                    remote_tools::execute_remote_tool(
                        &state,
                        &tx,
                        &p,
                        remote,
                        cancellation_receiver.clone(),
                    )
                    .await
                } else {
                    let execute = tools::execute_tool_with_file_lease(
                        ws_path.as_deref(),
                        scratch_path.as_deref(),
                        &p.tool_name,
                        &p.args,
                        tools::ToolExecutionOptions {
                            timeout_ms: execution_timeout_ms,
                            bash_options,
                            allow_external_paths: external_path_permission,
                            hashline: Some(hashline_ctx),
                            visualization_root: visualization_path.as_deref(),
                        },
                        Some(tool_permit.clone()),
                        file_resources.clone(),
                    );
                    if matches!(p.tool_name.as_str(), "Read" | "Glob" | "Grep") {
                        let mut read_cancellation = cancellation_receiver.clone();
                        tokio::select! {
                            result = execute => result,
                            _ = wait_for_tool_cancellation(&mut read_cancellation) => {
                                tool_aborted_result(&p, call_started)
                            }
                        }
                    } else {
                        execute.await
                    }
                };
                result.tool_call_id = p.tool_call_id.clone();

                // Bash is intentionally classified as observed workspace
                // activity, not as a direct model write: a command may invoke
                // scripts or tools whose actual author cannot be inferred.
                if let (Some(before), Some(root)) = (workspace_before.as_ref(), ws_path.as_deref()) {
                    if let Ok(after) = artifacts::snapshot_workspace(root) {
                        let st = state.lock().await;
                        if let Err(error) = artifacts::record_workspace_diff(
                            &st.db, &p.session_id, p.turn_id.as_deref(), &p.tool_call_id,
                            before, &after,
                        ) {
                            tracing::warn!(session_id = %p.session_id, error = %error, "artifact workspace diff recording failed");
                        }
                    }
                }

                if let Some(pending) = pending_review {
                    if result.ok {
                        match review::finalize_change(&pending) {
                            Ok(change) => {
                                if let Some(object) = result.content.as_object_mut() {
                                    object.insert(
                                        "review".to_string(),
                                        serde_json::to_value(change).map_err(|error| {
                                            rpc_err(1000, error.to_string(), "INTERNAL")
                                        })?,
                                    );
                                }
                            }
                            Err(error) => {
                                tracing::warn!(
                                    session_id = %p.session_id,
                                    tool_call_id = %p.tool_call_id,
                                    error = %error,
                                    "review snapshot finalization failed"
                                );
                                review::discard_change(pending);
                            }
                        }
                    } else {
                        review::discard_change(pending);
                    }
                }

                // ADR 0329: a session that resolved its merge conflict (or
                // aborted the merge) drops its conflict badge before the turn
                // ends and the sidebar refreshes.
                if p.delegation_id.is_none()
                    && matches!(p.tool_name.as_str(), "Write" | "Edit" | "Bash")
                {
                    crate::session_worktrees::lifecycle::refresh_conflict_status(
                        &state,
                        &crate::session_worktrees::git::GitRunner::default(),
                        &p.session_id,
                    )
                    .await;
                }

                let st = state.lock().await;
                // Scratch files are temp by definition: keep them out of the
                // artifacts table so the work panel file list only shows
                // workspace deliverables (D114).
                let result_root = result.content.get("root").and_then(|v| v.as_str());
                if remote_workspace.is_none()
                    && result.ok
                    && result_root == Some("workspace")
                    && matches!(p.tool_name.as_str(), "Write" | "Edit")
                {
                    if let Some(rel) = result.content.get("path").and_then(|v| v.as_str()) {
                        let abs = match ws_path.as_deref() {
                            Some(root) => root.join(rel).to_string_lossy().to_string(),
                            None => rel.to_string(),
                        };
                        let op = if p.tool_name == "Write" {
                            "write"
                        } else {
                            "edit"
                        };
                        if let Err(error) = artifacts::record_observed(
                            &st.db, &p.session_id, p.turn_id.as_deref(), Some(&p.tool_call_id),
                            Path::new(&abs), op, "host_tool", "confirmed", None,
                        ) {
                            tracing::warn!(session_id = %p.session_id, error = %error, "artifact direct write recording failed");
                        }
                    }
                }
                // `overhead_ms` is the host's own share outside approval and the
                // tool body: workspace resolution, the state lock, artifacts and
                // audit writes. It should stay near zero; if it does not, the
                // bottleneck is host-core itself rather than the user or the model.
                let total_ms = call_started.elapsed().as_millis() as u64;
                let overhead_ms =
                    total_ms.saturating_sub(permission_wait_ms.saturating_add(result.duration_ms));
                let mut execute_audit = json!({
                    "toolName": p.tool_name,
                    "toolCallId": p.tool_call_id,
                    "externalPathPermission": external_path_permission,
                    "ok": result.ok,
                    "durationMs": result.duration_ms,
                    "errorCode": result.error_code,
                    "prompted": prompted,
                    "permissionWaitMs": permission_wait_ms,
                    "admissionWaitMs": tool_permit.wait_ms,
                    "admissionInitialWaitReason": tool_permit.initial_wait_reason,
                    "overheadMs": overhead_ms,
                    "totalMs": total_ms
                });
                if let Some(shell_id) = result.command_shell_id.as_deref() {
                    execute_audit["commandShellId"] = json!(shell_id);
                }
                let _ = audit::append(&st.db, "tool_execute", Some(&p.session_id), execute_audit);

                serde_json::to_value(result).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
            }
            .await;
    clear_bash_cancellation(&state, &p).await;
    clear_tool_cancellation(&state, &p).await;
    state.lock().await.tool_admissions.finish(admission_key);
    outcome
}
