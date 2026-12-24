use super::*;
use std::collections::HashMap;
use tokio::sync::watch;
use uuid::Uuid;

type AdmissionKey = (String, String, Uuid);

/// Per-invocation admission separates a pending call from work already
/// dispatched. The state mutex serializes invalidation with `claim`.
#[derive(Default)]
pub(crate) struct Admissions {
    active: HashMap<AdmissionKey, Option<watch::Sender<bool>>>,
    early: HashMap<AdmissionKey, Instant>,
}

impl Admissions {
    pub(super) fn register(
        &mut self,
        key: &mut Option<AdmissionKey>,
    ) -> Option<watch::Receiver<bool>> {
        if key.as_ref().is_some_and(|id| self.active.contains_key(id)) {
            *key = None;
            return Some(watch::channel(true).1);
        }
        let key = key.as_ref()?;
        let skipped = self
            .early
            .remove(key)
            .is_some_and(|at| at.elapsed() < Duration::from_secs(60));
        let (sender, receiver) = watch::channel(skipped);
        self.active.insert(key.clone(), Some(sender));
        Some(receiver)
    }

    /// Atomically closes the cancellation window. False means the call was
    /// invalidated (or this is a duplicate admission) and must not dispatch.
    pub(super) fn claim(&mut self, key: &Option<AdmissionKey>) -> bool {
        let Some(key) = key else {
            return true;
        };
        self.active
            .get_mut(key)
            .and_then(Option::take)
            .is_some_and(|sender| !*sender.borrow())
    }

    pub(super) fn finish(&mut self, key: Option<AdmissionKey>) {
        if let Some(key) = key {
            self.active.remove(&key);
        }
    }

    pub(crate) fn clear(&mut self) {
        self.active.clear();
        self.early.clear();
    }

    fn invalidate(&mut self, key: AdmissionKey) -> bool {
        if let Some(entry) = self.active.get(&key) {
            let Some(sender) = entry else {
                return false;
            };
            sender.send_replace(true);
            return true;
        }
        self.early
            .retain(|_, at| at.elapsed() < Duration::from_secs(60));
        if self.early.len() < 1024 {
            self.early.insert(key, Instant::now());
        }
        false
    }
}

pub(super) fn key(params: &Value, call: &ToolsExecuteParams) -> Option<AdmissionKey> {
    let id = Uuid::parse_str(params.get("admissionId")?.as_str()?).ok()?;
    Some((call.session_id.clone(), call.tool_call_id.clone(), id))
}

pub(super) async fn skip(
    state: Arc<Mutex<AppState>>,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let field = |name: &str| {
        params
            .get(name)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 1024)
            .ok_or_else(|| rpc_err(1002, format!("Invalid {name}"), "INVALID_PARAMS"))
    };
    let id = Uuid::parse_str(field("admissionId")?)
        .map_err(|_| rpc_err(1002, "Invalid admissionId", "INVALID_PARAMS"))?;
    let key = (
        field("sessionId")?.to_owned(),
        field("toolCallId")?.to_owned(),
        id,
    );
    let found = state.lock().await.tool_admissions.invalidate(key);
    Ok(json!({ "ok": true, "found": found }))
}

pub(super) fn skipped(call: &ToolsExecuteParams, started: Instant) -> Value {
    json!({
        "toolCallId": call.tool_call_id,
        "ok": false,
        "isError": true,
        "errorCode": "TOOL_SKIPPED",
        "durationMs": started.elapsed().as_millis() as u64,
        "content": { "code": "TOOL_SKIPPED", "error": "Skipped because new user input is waiting." }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skip_and_dispatch_are_exclusive_per_invocation() {
        let mut admissions = Admissions::default();
        for race in ["early", "awaiting", "started"] {
            let key = (
                "session".to_owned(),
                "reused-call".to_owned(),
                Uuid::new_v4(),
            );
            if race == "early" {
                assert!(!admissions.invalidate(key.clone()));
            }
            let mut identity = Some(key.clone());
            let receiver = admissions.register(&mut identity);
            let mut duplicate = identity.clone();
            assert!(tool_cancellation_requested(
                &admissions.register(&mut duplicate)
            ));
            assert!(duplicate.is_none());
            if race == "awaiting" {
                assert!(admissions.invalidate(key.clone()));
            }
            assert_eq!(tool_cancellation_requested(&receiver), race != "started");
            assert_eq!(admissions.claim(&identity), race == "started");
            assert!(!admissions.invalidate(key));
            assert!(!admissions.claim(&identity));
            admissions.finish(identity);
            assert!(admissions.active.is_empty() && admissions.early.is_empty());
        }
    }
}
