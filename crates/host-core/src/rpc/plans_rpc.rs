// RPC handlers for the plans.* and goals.* domains, extracted from rpc/mod.rs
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
        "plans.pending" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            let (pending, planning_state, kind, goal, goals) = {
                let crate::state::AppState { db, plans, .. } = &*st;
                let pending = plans
                    .pending_for_session(db, session_id)
                    .map_err(plan_rpc_err)?;
                let planning_state = session_id
                    .map(|id| plans.state_for_session(db, id))
                    .transpose()
                    .map_err(plan_rpc_err)?;
                // The session's own mode names the contract being authored even
                // when no proposal exists yet (Plan/Goal `planning`).
                let kind = session_id
                    .map(|id| plans.active_kind(db, id))
                    .transpose()
                    .map_err(plan_rpc_err)?
                    .flatten();
                let goal = session_id
                    .map(|id| plans.goal_for_session(db, id))
                    .transpose()
                    .map_err(plan_rpc_err)?
                    .flatten();
                let goals = if session_id.is_none() {
                    plans.current_goals(db).map_err(plan_rpc_err)?
                } else {
                    Vec::new()
                };
                (pending, planning_state, kind, goal, goals)
            };
            Ok(
                json!({ "plans": pending, "state": planning_state, "kind": kind, "goal": goal, "goals": goals }),
            )
        }
        "plans.enter" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|id| id.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|id| id.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            // Older sidecars only knew Plan; absent means Plan (D198).
            let kind = params
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or(plans::KIND_PLAN);
            let kind = plans::normalize_kind(kind)
                .ok_or_else(|| rpc_err(1002, "kind must be 'plan' or 'goal'", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let planning_state = {
                let crate::state::AppState { db, plans, .. } = &*st;
                plans
                    .enter(db, session_id, turn_id, tool_call_id, kind)
                    .map_err(plan_rpc_err)?;
                plans
                    .state_for_session(db, session_id)
                    .map_err(plan_rpc_err)?
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": session_id,
                    "state": planning_state,
                    "kind": kind,
                }),
            )
            .await;
            Ok(json!({ "ok": true, "state": planning_state, "kind": kind }))
        }
        "plans.submit" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let title = params
                .get("title")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "title required", "INVALID_PARAMS"))?;
            let markdown = params
                .get("markdown")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "markdown required", "INVALID_PARAMS"))?;
            let question = params
                .get("question")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "question required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            let kind = params
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or(plans::KIND_PLAN);
            let kind = plans::normalize_kind(kind)
                .ok_or_else(|| rpc_err(1002, "kind must be 'plan' or 'goal'", "INVALID_PARAMS"))?;
            let proposal = {
                let guard = state.lock().await;
                let st = &*guard;
                let workspace = resolve_plan_workspace(st, session_id)?;
                st.plans
                    .submit(
                        &st.db,
                        crate::plans::PlanSubmitParams {
                            workspace_root: &workspace,
                            session_id,
                            turn_id,
                            tool_call_id,
                            kind,
                            title,
                            markdown,
                            question,
                        },
                    )
                    .map_err(plan_rpc_err)?
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": session_id,
                    "state": "awaiting_approval",
                    "kind": proposal.kind,
                    "proposalId": proposal.id,
                    "proposal": proposal
                }),
            )
            .await;
            Ok(json!({ "status": "pending", "proposal": proposal }))
        }
        "plans.resolve" => {
            let proposal_id = params
                .get("proposalId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "proposalId required", "INVALID_PARAMS"))?;
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            let action = params.get("action").and_then(|v| v.as_str()).unwrap_or("");
            let version = params.get("version").and_then(|v| v.as_i64());
            let target = params.get("targetPermissionMode").and_then(|v| v.as_str());
            let (resolution, goal) = {
                let guard = state.lock().await;
                let st = &*guard;
                let workspace = if action == "approve" {
                    resolve_plan_workspace_if_available(st, session_id)?
                } else {
                    None
                };
                let resolution = st
                    .plans
                    .resolve(
                        &st.db,
                        crate::plans::PlanResolveParams {
                            workspace_root: workspace.as_deref(),
                            proposal_id,
                            session_id,
                            turn_id,
                            tool_call_id,
                            version,
                            action,
                            target_permission_mode: target,
                        },
                    )
                    .map_err(plan_rpc_err)?;
                let goal = if resolution.proposal.kind == plans::KIND_GOAL {
                    st.plans
                        .goal_for_session(&st.db, &resolution.proposal.session_id)
                        .map_err(plan_rpc_err)?
                } else {
                    None
                };
                (resolution, goal)
            };
            let state_name = if resolution.status == plans::STATUS_APPROVED {
                "inactive"
            } else {
                "planning"
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": resolution.proposal.session_id,
                    "state": state_name,
                    "kind": resolution.proposal.kind,
                    "proposalId": resolution.proposal.id,
                    "proposal": resolution.proposal,
                    "action": resolution.action,
                    "targetPermissionMode": resolution.target_permission_mode,
                    "execution": resolution.execution,
                    "goal": goal
                }),
            )
            .await;
            Ok(json!({
                "ok": true,
                "proposal": resolution.proposal,
                "state": state_name,
                "action": resolution.action,
                "targetPermissionMode": resolution.target_permission_mode,
                "execution": resolution.execution,
                "goal": goal
            }))
        }
        "plans.queuedExecutions" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            let executions = st
                .plans
                .queued_executions(&st.db, session_id)
                .map_err(plan_rpc_err)?;
            Ok(json!({ "executions": executions }))
        }
        "plans.claimExecution" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let execution = {
                let st = state.lock().await;
                st.plans
                    .claim_execution(&st.db, execution_id)
                    .map_err(plan_rpc_err)?
            };
            let goal = if execution.kind == plans::KIND_GOAL {
                let st = state.lock().await;
                st.plans
                    .goal_for_session(&st.db, &execution.session_id)
                    .map_err(plan_rpc_err)?
            } else {
                None
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": execution.session_id,
                    "proposalId": execution.proposal_id,
                    "state": "inactive",
                    "kind": execution.kind,
                    "execution": execution,
                    "goal": goal,
                }),
            )
            .await;
            Ok(json!({ "execution": execution, "goal": goal }))
        }
        "plans.finishExecution" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let status = params
                .get("status")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "status required", "INVALID_PARAMS"))?;
            let execution = {
                let st = state.lock().await;
                st.plans
                    .finish_execution(
                        &st.db,
                        execution_id,
                        status,
                        params.get("errorCode").and_then(|v| v.as_str()),
                    )
                    .map_err(plan_rpc_err)?
            };
            let goal = if execution.kind == plans::KIND_GOAL {
                let st = state.lock().await;
                st.plans
                    .goal_for_session(&st.db, &execution.session_id)
                    .map_err(plan_rpc_err)?
            } else {
                None
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": execution.session_id,
                    "proposalId": execution.proposal_id,
                    "state": "inactive",
                    "kind": execution.kind,
                    "execution": execution,
                    "goal": goal,
                }),
            )
            .await;
            Ok(json!({ "execution": execution, "goal": goal }))
        }
        "plans.abort" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let (changed, kind) = {
                let st = state.lock().await;
                let changed = st
                    .plans
                    .abort_session(&st.db, session_id)
                    .map_err(plan_rpc_err)?;
                // Only a session that still exists can name the contract it
                // returns to, and only such a session can have changed here.
                let kind = if changed {
                    st.plans
                        .active_kind(&st.db, session_id)
                        .map_err(plan_rpc_err)?
                } else {
                    None
                };
                (changed, kind)
            };
            if changed {
                emit_notification(
                    &tx,
                    "plans.changed",
                    json!({ "sessionId": session_id, "state": "planning", "kind": kind }),
                )
                .await;
            }
            Ok(json!({ "ok": true, "changed": changed }))
        }
        "goals.report" => {
            let session_id = params
                .get("sessionId")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let proposal_id = params
                .get("proposalId")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "proposalId required", "INVALID_PARAMS"))?;
            let execution_id = params
                .get("executionId")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let report = params
                .get("report")
                .cloned()
                .ok_or_else(|| rpc_err(1002, "report required", "INVALID_PARAMS"))
                .and_then(|value| {
                    serde_json::from_value::<plans::GoalProgressReport>(value)
                        .map_err(|_| rpc_err(1002, "report is invalid", "INVALID_PARAMS"))
                })?;
            let goal = {
                let st = state.lock().await;
                st.plans
                    .report_goal(
                        &st.db,
                        session_id,
                        proposal_id,
                        execution_id,
                        turn_id,
                        &report,
                    )
                    .map_err(plan_rpc_err)?
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": session_id,
                    "proposalId": proposal_id,
                    "state": "inactive",
                    "kind": plans::KIND_GOAL,
                    "goal": goal,
                }),
            )
            .await;
            Ok(json!({ "goal": goal }))
        }
        "goals.control" => {
            let session_id = params
                .get("sessionId")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let proposal_id = params
                .get("proposalId")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "proposalId required", "INVALID_PARAMS"))?;
            let action = params
                .get("action")
                .and_then(|value| value.as_str())
                .unwrap_or("");
            let result = {
                let st = state.lock().await;
                st.plans
                    .control_goal(&st.db, session_id, proposal_id, action)
                    .map_err(plan_rpc_err)?
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": session_id,
                    "proposalId": result.goal.proposal_id,
                    "state": "inactive",
                    "kind": plans::KIND_GOAL,
                    "goal": result.goal,
                    "execution": result.execution,
                }),
            )
            .await;
            Ok(json!(result))
        }
        "goals.budget.update" => {
            let session_id = params
                .get("sessionId")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let proposal_id = params
                .get("proposalId")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "proposalId required", "INVALID_PARAMS"))?;
            let budget = params
                .get("budget")
                .cloned()
                .ok_or_else(|| rpc_err(1002, "budget required", "GOAL_BUDGET_INVALID"))
                .and_then(|value| {
                    serde_json::from_value::<plans::GoalBudget>(value)
                        .map_err(|_| rpc_err(1002, "budget is invalid", "GOAL_BUDGET_INVALID"))
                })?;
            let result = {
                let st = state.lock().await;
                st.plans
                    .update_goal_budget(&st.db, session_id, proposal_id, budget)
                    .map_err(plan_rpc_err)?
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": session_id,
                    "proposalId": result.goal.proposal_id,
                    "state": "inactive",
                    "kind": plans::KIND_GOAL,
                    "goal": result.goal,
                }),
            )
            .await;
            Ok(json!(result))
        }
        _ => Err(rpc_err(
            1002,
            format!("unknown plans rpc method: {method}"),
            "INVALID_PARAMS",
        )),
    }
}
