use std::time::Instant;

use serde_json::Value;

/// Only synthetic numeric sequence numbers are echoed, never session or message IDs.
pub(super) fn report(params: &Value, started: Instant, locked: Instant, read: Instant) {
    let finished = Instant::now();
    if !matches!(std::env::var("PI_RPC_LOCK_TIMING"), Ok(value) if !value.is_empty() && value != "0")
    {
        return;
    }
    let probe = params
        .get("timingProbe")
        .and_then(Value::as_u64)
        .unwrap_or(u64::MAX);
    eprintln!(
        "pi.rpc.lock_timing method=session.get probe={probe} wait_ms={:.3} read_ms={:.3} decorate_ms={:.3} total_ms={:.3}",
        (locked - started).as_secs_f64() * 1000.0,
        (read - locked).as_secs_f64() * 1000.0,
        (finished - read).as_secs_f64() * 1000.0,
        (finished - started).as_secs_f64() * 1000.0,
    );
}
