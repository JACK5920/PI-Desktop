// Parsing and validation for the `session.get` read window, extracted from
// rpc/session_rpc.rs so the handler stays small and the validation rules have
// one owner. Behaviour is unchanged.

use serde_json::Value;

use super::*;

pub(super) struct SessionGetRead<'a> {
    pub(super) id: &'a str,
    pub(super) message_before: Option<i64>,
    pub(super) message_around: Option<String>,
    pub(super) message_limit: Option<i64>,
    pub(super) content_limit: Option<usize>,
}

pub(super) fn parse(params: &Value) -> Result<SessionGetRead<'_>, JsonRpcError> {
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
        || (message_around.is_some() && (message_before.is_some() || message_limit.is_none()))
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
    Ok(SessionGetRead {
        id,
        message_before,
        message_around,
        message_limit,
        content_limit,
    })
}
