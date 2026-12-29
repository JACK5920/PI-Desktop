
use super::*;

#[test]
fn default_title_matches_the_german_french_and_spanish_placeholders() {
    // The renderer lowercases `chat.untitledTask` before persisting (#1755);
    // the nav.newChat labels resolve through the same to_lowercase path.
    assert!(is_default_title("neue aufgabe"));
    assert!(is_default_title("Nouvelle tâche"));
    assert!(is_default_title("nueva tarea"));
    assert!(is_default_title("Neuer Chat"));
    assert!(is_default_title("nuevo chat"));
    assert!(is_default_title("Nouvelle discussion"));
    assert!(!is_default_title("real session name"));
}
use crate::workspace::simple_canonicalize;

fn test_db() -> Database {
    let dir = std::env::temp_dir().join(format!("pi-desktop-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    Database::open(&dir.join("test.sqlite")).unwrap()
}

#[test]
fn engine_origin_survives_a_transcript_round_trip() {
    let mut message = user_msg("engine-roundtrip", "hi", "2025-05-01T00:00:00Z");
    message.role = "assistant".into();
    message.engine_origin = Some("omp".into());
    let (record, _) = ui_to_record(&message);
    let restored = record_to_ui(record);
    assert_eq!(restored.engine_origin.as_deref(), Some("omp"));
}

fn user_msg(id: &str, content: &str, ts: &str) -> UiMessage {
    UiMessage {
        id: id.into(),
        role: "user".into(),
        content: content.into(),
        command: None,
        skill_mentions: None,
        agent_mentions: None,
        attachments: None,
        voice_origin: None,
        steering: None,
        created_at: ts.into(),
        thinking: None,
        status: None,
        model_id: None,
        provider_id: None,
        engine_origin: None,
        usage: None,
        response_duration_ms: None,
        response_output_tokens: None,
        error: None,
        revision_root_id: None,
        revision_count: None,
        active_revision: None,
        tool_name: None,
        tool_call_id: None,
        tool_status: None,
        tool_args: None,
        tool_result: None,
        tool_completed_at: None,
        tool_duration_ms: None,
        is_error: None,
        parent_tool_call_id: None,
        nested_parent_tool_call_id: None,
        agent_name: None,
        hosted_search: None,
        model_system: None,
        provider_replay: None,
        session_message: None,
    }
}

#[test]
fn agent_mentions_roundtrip_in_record_metadata() {
    let mut message = user_msg("agent-mention", "inspect", "2025-05-01T00:00:01Z");
    message.command = Some("@explorer inspect".into());
    message.agent_mentions = Some(vec![AgentMention {
        start: 0,
        end: 9,
        name: "explorer".into(),
    }]);
    let (record, _) = ui_to_record(&message);
    let restored = record_to_ui(record);
    assert_eq!(restored.command.as_deref(), Some("@explorer inspect"));
    assert_eq!(restored.agent_mentions.unwrap()[0].name, "explorer");
}

/// A failed transcript device flush must not leave an index row that makes
/// replay of the same append a no-op.
#[cfg(unix)]
#[tokio::test]
async fn a_failed_transcript_flush_can_be_retried_without_a_phantom_index() {
    use std::os::unix::fs::symlink;

    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let transcript_path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    if transcript_path.exists() {
        std::fs::remove_file(&transcript_path).unwrap();
    }
    std::fs::create_dir_all(transcript_path.parent().unwrap()).unwrap();
    symlink("/dev/null", &transcript_path).unwrap();

    let message = user_msg("retry-after-flush-failure", "body", "2025-05-01T00:00:00Z");
    let (written, committed) =
        transcripts::commit_writes_of(async { append_message(&db, &session.id, &message, None) })
            .await;
    assert!(
        written.is_err() || committed.is_err(),
        "the append must report the device flush failure"
    );

    std::fs::remove_file(&transcript_path).unwrap();
    let (retried, committed) =
        transcripts::commit_writes_of(async { append_message(&db, &session.id, &message, None) })
            .await;
    retried.expect("retry should append after the device recovers");
    committed.expect("retry should commit its durable transcript line");

    let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    let index_count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND id = ?2",
            params![session.id, message.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        records
            .iter()
            .filter(|record| record.id == message.id)
            .count(),
        1,
        "the canonical transcript should hold the retried message once"
    );
    assert_eq!(
        index_count, 1,
        "the index should hold the retried message once"
    );
}

fn checkpoint(first: &str, through: &str) -> CompactionRecord {
    CompactionRecord {
        id: Uuid::new_v4().to_string(),
        summary: "durable summary".into(),
        first_kept_message_id: Some(first.into()),
        through_message_id: through.into(),
        tokens_before: 120_000,
        usage: None,
        retained_tail: Some(json!([{
            "role": "user",
            "content": "recent",
            "timestamp": 1
        }])),
        details: None,
        provider_id: Some("provider-1".into()),
        model_id: Some("model-1".into()),
        created_at: "2026-07-28T00:00:03Z".into(),
    }
}

#[test]
fn user_insert_receipt_only_reports_first_valid_turn_append() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    let message = user_msg("submitted", "durable input", "2026-07-28T00:00:00Z");
    assert_eq!(
        append_message_with_receipt(&db, &session.id, &message, Some(&turn)).unwrap(),
        Some(message.id.clone())
    );
    assert_eq!(
        append_message_with_receipt(&db, &session.id, &message, Some(&turn)).unwrap(),
        None
    );
    let orphan = user_msg("orphan", "historical input", "2026-07-28T00:00:01Z");
    assert_eq!(
        append_message_with_receipt(&db, &session.id, &orphan, Some("missing-turn")).unwrap(),
        None
    );
}

#[test]
fn append_message_without_a_live_same_session_turn_keeps_the_message() {
    let db = test_db();
    let source = create_session(&db, None, None, None, None, None).unwrap();
    let target = create_session(&db, None, None, None, None, None).unwrap();
    let source_turn = begin_turn(&db, &source.id, None, None).unwrap();
    let missing = user_msg("missing-turn-message", "kept", "2026-07-28T00:00:00Z");
    let cross_session = user_msg(
        "cross-session-turn-message",
        "also kept",
        "2026-07-28T00:00:01Z",
    );

    append_message(&db, &target.id, &missing, Some("missing-turn"))
        .expect("a stale optional turn must not block transcript persistence");
    append_message(&db, &target.id, &cross_session, Some(&source_turn))
        .expect("a turn owned by another session must not block transcript persistence");

    let links: Vec<(String, Option<String>)> = db
        .conn()
        .prepare("SELECT id, turn_id FROM messages WHERE session_id = ?1 ORDER BY seq")
        .unwrap()
        .query_map(params![target.id], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        links,
        vec![(missing.id.clone(), None), (cross_session.id.clone(), None),]
    );
    assert_eq!(
        get_session(&db, &target.id)
            .unwrap()
            .unwrap()
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        vec![missing.id.as_str(), cross_session.id.as_str()]
    );
}

#[test]
fn replay_after_a_failed_index_insert_updates_transcript_without_duplicate_or_reordering() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn_id = begin_turn(&db, &session.id, None, None).unwrap();
    let before = user_msg("before", "before", "2026-07-28T00:00:00Z");
    let replay = user_msg("replay", "latest replay snapshot", "2026-07-28T00:00:01Z");
    let old_replay = user_msg("replay", "old failed snapshot", "2026-07-28T00:00:01Z");
    let after = user_msg("after", "after", "2026-07-28T00:00:02Z");
    append_message(&db, &session.id, &before, Some(&turn_id)).unwrap();

    // Older hosts wrote the transcript line before the index transaction;
    // repeated retries could leave multiple stale copies while the index stayed absent.
    let (record, _) = ui_to_record(&old_replay);
    let created_at = session_created_at(&db, &session.id).unwrap();
    transcripts::append_message(db.data_dir(), &session.id, &created_at, &record).unwrap();
    transcripts::append_message(db.data_dir(), &session.id, &created_at, &record).unwrap();
    append_message(&db, &session.id, &after, Some(&turn_id)).unwrap();

    append_message(&db, &session.id, &replay, Some("missing-turn"))
        .expect("replaying an old outbox entry must reconcile the existing transcript line");

    let indexed: Vec<(String, i64, Option<String>)> = db
        .conn()
        .prepare("SELECT id, seq, turn_id FROM messages WHERE session_id = ?1 ORDER BY seq")
        .unwrap()
        .query_map(params![session.id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        indexed,
        vec![
            (before.id.clone(), 0, Some(turn_id.clone())),
            (replay.id.clone(), 1, None),
            (after.id.clone(), 2, Some(turn_id.clone())),
        ]
    );
    let last_seq: i64 = db
        .conn()
        .query_row(
            "SELECT last_seq FROM sessions WHERE id = ?1",
            params![session.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(last_seq, 3);

    let transcript = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    assert_eq!(
        transcript
            .iter()
            .filter(|record| record.id == replay.id)
            .count(),
        2,
        "replay updates existing lines but does not append another copy"
    );
    let restored = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        restored
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        vec![before.id.as_str(), replay.id.as_str(), after.id.as_str()]
    );
    assert_eq!(restored.messages[1].content, replay.content);
    assert_eq!(
        search_messages(&db, &replay.content, 10)
            .unwrap()
            .iter()
            .map(|hit| hit.message_id.as_str())
            .collect::<Vec<_>>(),
        vec![replay.id.as_str()]
    );

    let next = user_msg("next", "after repair", "2026-07-28T00:00:03Z");
    append_message(&db, &session.id, &next, Some(&turn_id)).unwrap();
    let next_seq: i64 = db
        .conn()
        .query_row(
            "SELECT seq FROM messages WHERE session_id = ?1 AND id = ?2",
            params![session.id, next.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(next_seq, 3);
}

#[test]
fn compaction_survives_restart_and_late_truncation_but_not_early_truncation() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let messages = [
        user_msg("u1", "old", "2026-07-28T00:00:00Z"),
        user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
        user_msg("u3", "after", "2026-07-28T00:00:02Z"),
    ];
    for message in &messages {
        append_message(&db, &session.id, message, None).unwrap();
    }
    append_compaction(&db, &session.id, &checkpoint("u2", "u2")).unwrap();

    let restored = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(restored.messages.len(), 3);
    assert_eq!(
        restored.compaction.as_ref().unwrap().through_message_id,
        "u2"
    );

    replace_messages(&db, &session.id, &messages[..2]).unwrap();
    assert!(get_session(&db, &session.id)
        .unwrap()
        .unwrap()
        .compaction
        .is_some());

    replace_messages(&db, &session.id, &messages[..1]).unwrap();
    assert!(get_session(&db, &session.id)
        .unwrap()
        .unwrap()
        .compaction
        .is_none());
}

#[test]
fn the_whole_checkpoint_chain_survives_restart_and_partial_truncation() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let messages = [
        user_msg("u1", "old", "2026-07-28T00:00:00Z"),
        user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
        user_msg("u3", "after", "2026-07-28T00:00:02Z"),
    ];
    for message in &messages {
        append_message(&db, &session.id, message, None).unwrap();
    }
    append_compaction(&db, &session.id, &checkpoint("u1", "u1")).unwrap();
    append_compaction(&db, &session.id, &checkpoint("u2", "u3")).unwrap();

    let restored = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(restored.compactions.len(), 2);
    // `compaction` stays the newest one: it is what the runtime reinstalls.
    assert_eq!(
        restored.compaction.as_ref().unwrap().id,
        restored.compactions[1].id
    );

    // Truncating past the second anchor invalidates that record alone.
    replace_messages(&db, &session.id, &messages[..2]).unwrap();
    let after = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        after
            .compactions
            .iter()
            .map(|record| record.through_message_id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1"]
    );
}

#[test]
fn fork_remaps_each_checkpoint_in_the_chain_on_its_own() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let messages = [
        user_msg("u1", "old", "2026-07-28T00:00:00Z"),
        user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
    ];
    for message in &messages {
        append_message(&db, &session.id, message, None).unwrap();
    }
    append_compaction(&db, &session.id, &checkpoint("u1", "u1")).unwrap();
    append_compaction(&db, &session.id, &checkpoint("u2", "u2")).unwrap();

    let ForkSessionResult::Created(full) =
        fork_session_through(&db, &session.id, None, None).unwrap()
    else {
        panic!("expected fork");
    };
    assert_eq!(
        full.compactions
            .iter()
            .map(|record| record.through_message_id.as_str())
            .collect::<Vec<_>>(),
        vec![full.messages[0].id.as_str(), full.messages[1].id.as_str()]
    );

    // A fork that cuts the later anchor keeps the earlier checkpoint.
    let ForkSessionResult::Created(partial) =
        fork_session_through(&db, &session.id, None, Some("u1")).unwrap()
    else {
        panic!("expected fork");
    };
    assert_eq!(partial.compactions.len(), 1);
    assert_eq!(
        partial.compactions[0].through_message_id,
        partial.messages[0].id
    );
}

#[test]
fn fork_copies_only_a_checkpoint_whose_boundary_is_included() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let messages = [
        user_msg("u1", "old", "2026-07-28T00:00:00Z"),
        user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
    ];
    for message in &messages {
        append_message(&db, &session.id, message, None).unwrap();
    }
    append_compaction(&db, &session.id, &checkpoint("u2", "u2")).unwrap();

    let ForkSessionResult::Created(before) =
        fork_session_through(&db, &session.id, None, Some("u1")).unwrap()
    else {
        panic!("expected fork");
    };
    assert!(before.compaction.is_none());

    let ForkSessionResult::Created(including) =
        fork_session_through(&db, &session.id, None, Some("u2")).unwrap()
    else {
        panic!("expected fork");
    };
    let copied = including.compaction.unwrap();
    assert_eq!(
        copied.first_kept_message_id.as_deref(),
        Some(including.messages[1].id.as_str())
    );
    assert_eq!(copied.through_message_id, including.messages[1].id);
    assert_ne!(
        copied.id,
        get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .compaction
            .unwrap()
            .id
    );
}

#[test]
fn configure_session_persists_pi_runtime_selection() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, Some("/tmp/x".into())).unwrap();
    db.conn()
        .execute(
            "INSERT INTO providers (
                    id, name, vendor_key, type, protocol, enabled, base_url,
                    auth_kind, secret_ref, api_style, default_model_id,
                    created_at, updated_at
                 ) VALUES (
                    'provider-1', 'Provider', 'custom', 'openai_compatible',
                    'openai_compatible', 1, NULL, 'none', NULL,
                    'chat_completions', 'model-1', 1, 1
                 )",
            [],
        )
        .unwrap();

    let configured = configure_session_with_thinking(
        &db,
        &session.id,
        "chat",
        Some("provider-1"),
        Some("model-1"),
        Some("high"),
        None,
    )
    .unwrap()
    .unwrap();

    assert_eq!(configured.mode, "plan");
    assert_eq!(configured.provider_id.as_deref(), Some("provider-1"));
    assert_eq!(configured.model_id.as_deref(), Some("model-1"));
    assert_eq!(configured.thinking_level, "high");
    // Omitting the new field is backwards-compatible and preserves the
    // configured value rather than resetting it to off.
    let preserved = configure_session(&db, &session.id, "chat", None, None)
        .unwrap()
        .unwrap();
    assert_eq!(preserved.thinking_level, "high");
    assert!(configure_session(&db, &session.id, "invalid", None, None).is_err());
    assert!(configure_session_with_thinking(
        &db,
        &session.id,
        "chat",
        None,
        None,
        Some("turbo"),
        None,
    )
    .is_err());
    let omitted =
        configure_session_with_thinking(&db, &session.id, "chat", None, None, Some("omit"), None)
            .unwrap()
            .unwrap();
    assert_eq!(omitted.thinking_level, "omit");
}

/// ADR 0334: `/fast` is stored per session, survives configures that do
/// not mention it, and is copied by a fork.
#[test]
fn session_fast_mode_is_persisted_preserved_and_forked() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    assert!(!session.fast_mode);

    let set = |enabled: Option<bool>, mode: &str| {
        configure_session_with_fast_mode(
            &db,
            &session.id,
            mode,
            None,
            None,
            None,
            None,
            enabled,
            None,
        )
        .unwrap()
        .unwrap()
    };
    assert!(set(Some(true), "agent").fast_mode);
    assert!(set(None, "plan").fast_mode);
    let kept = configure_session(&db, &session.id, "agent", None, None)
        .unwrap()
        .unwrap();
    assert!(kept.fast_mode);
    assert!(
        get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .summary
            .fast_mode
    );

    let ForkSessionResult::Created(fork) =
        fork_session_through(&db, &session.id, None, None).unwrap()
    else {
        panic!("expected fork");
    };
    assert!(fork.summary.fast_mode);
    assert!(
        get_session(&db, &fork.summary.id)
            .unwrap()
            .unwrap()
            .summary
            .fast_mode
    );

    assert!(!set(Some(false), "agent").fast_mode);

    let created = create_session_with_options(
        &db,
        SessionCreateOptions {
            fast_mode: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(created.fast_mode);
    assert!(
        get_session(&db, &created.id)
            .unwrap()
            .unwrap()
            .summary
            .fast_mode
    );
}

#[test]
fn create_session_permission_mode_is_optional_and_validated() {
    let db = test_db();
    let default_session = create_session(&db, None, None, None, None, None).unwrap();
    assert_eq!(default_session.permission_mode, "inherit");

    let worker = create_session_with_options(
        &db,
        SessionCreateOptions {
            title: Some("Worker".into()),
            mode: Some("agent".into()),
            thinking_level: Some("high".into()),
            permission_mode: Some("ask".into()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(worker.permission_mode, "ask");
    assert_eq!(worker.thinking_level, "high");

    assert!(create_session_with_options(
        &db,
        SessionCreateOptions {
            permission_mode: Some("unrestricted".into()),
            ..Default::default()
        },
    )
    .is_err());
}

#[test]
fn rename_session_normalizes_title_without_touching_activity() {
    let db = test_db();
    let session = create_session(&db, Some("Original".into()), None, None, None, None).unwrap();
    let before: i64 = db
        .conn()
        .query_row(
            "SELECT updated_at FROM sessions WHERE id = ?1",
            params![session.id],
            |row| row.get(0),
        )
        .unwrap();

    assert!(rename_session(&db, &session.id, "  Renamed task  ").unwrap());
    let renamed = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(renamed.summary.title, "Renamed task");
    let after: i64 = db
        .conn()
        .query_row(
            "SELECT updated_at FROM sessions WHERE id = ?1",
            params![session.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(after, before);

    assert!(rename_session(&db, &session.id, &"界".repeat(MAX_SESSION_TITLE_CHARS),).is_ok());
    assert!(rename_session(&db, &session.id, "   ").is_err());
    assert!(rename_session(&db, &session.id, &"x".repeat(MAX_SESSION_TITLE_CHARS + 1),).is_err());
    assert!(!rename_session(&db, "missing", "Valid").unwrap());
}

#[test]
fn derived_prompt_title_stays_eligible_for_the_title_plugin() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("user-1", "Fix the login button", "2026-01-01T00:00:01Z"),
        None,
    )
    .unwrap();
    let before: i64 = db
        .conn()
        .query_row(
            "SELECT updated_at FROM sessions WHERE id = ?1",
            params![session.id],
            |row| row.get(0),
        )
        .unwrap();

    assert!(derive_session_title(&db, &session.id, "Fix login bug").unwrap());
    let derived = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(derived.summary.title, "Fix login bug");
    let after: i64 = db
        .conn()
        .query_row(
            "SELECT updated_at FROM sessions WHERE id = ?1",
            params![session.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(after, before);

    // The derived text is still an automatic title: the plugin reads it as
    // the expected title and may replace it.
    let context = auto_title_context(&db, &session.id).unwrap().unwrap();
    assert_eq!(context.expected_title, "Fix login bug");
    assert_eq!(context.user_prompt, "Fix the login button");
    assert!(set_automatic_session_title(&db, &session.id, "Fix login bug", "Login fix").unwrap());
    assert_eq!(
        get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .summary
            .title,
        "Login fix"
    );
    assert!(auto_title_context(&db, &session.id).unwrap().is_none());
}

#[test]
fn derived_prompt_title_never_overrides_named_sessions() {
    let db = test_db();
    let manual = create_session(&db, None, None, None, None, None).unwrap();
    assert!(rename_session(&db, &manual.id, "Picked by user").unwrap());
    assert!(!derive_session_title(&db, &manual.id, "First prompt").unwrap());
    assert_eq!(
        get_session(&db, &manual.id).unwrap().unwrap().summary.title,
        "Picked by user"
    );

    let generated = create_session(&db, None, None, None, None, None).unwrap();
    assert!(set_automatic_session_title(&db, &generated.id, "New task", "Generated").unwrap());
    assert!(!derive_session_title(&db, &generated.id, "First prompt").unwrap());

    let named = create_session(&db, Some("Named up front".into()), None, None, None, None).unwrap();
    assert!(!derive_session_title(&db, &named.id, "First prompt").unwrap());

    let returned = create_session(&db, None, None, None, None, None).unwrap();
    assert!(derive_session_title(&db, &returned.id, "First prompt").unwrap());
    assert!(!derive_session_title(&db, &returned.id, "Second prompt").unwrap());
    assert_eq!(
        get_session(&db, &returned.id)
            .unwrap()
            .unwrap()
            .summary
            .title,
        "First prompt"
    );

    assert!(!derive_session_title(&db, "missing", "First prompt").unwrap());
    assert!(derive_session_title(&db, &returned.id, "  ").is_err());
}

#[test]
fn localized_placeholder_titles_accept_the_first_prompt_fallback() {
    let db = test_db();
    for placeholder in [
        "새 작업",
        "新建任務",
        "Tarefa sem título",
        "Yeni görev",
        "New chat",
        "new task",
        "new chat",
        "tarefa sem título",
        "nova conversa",
        "yeni görev",
        "yeni sohbet",
    ] {
        let session =
            create_session(&db, Some(placeholder.into()), None, None, None, None).unwrap();
        assert!(
            derive_session_title(&db, &session.id, "Derived label").unwrap(),
            "{placeholder} must accept the first-prompt fallback"
        );
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .summary
                .title,
            "Derived label"
        );
    }
}

#[test]
fn auto_title_context_is_limited_to_the_first_turn_and_bounded() {
    let db = test_db();
    let session = create_session_with_options(
        &db,
        SessionCreateOptions {
            provider_id: Some("provider".into()),
            model_id: Some("model".into()),
            ..Default::default()
        },
    )
    .unwrap();
    let first_prompt = "p".repeat(1_100);
    append_message(
        &db,
        &session.id,
        &user_msg("user-1", &first_prompt, "2026-01-01T00:00:01Z"),
        None,
    )
    .unwrap();
    let mut first_reply = user_msg("assistant-1", &"r".repeat(600), "2026-01-01T00:00:02Z");
    first_reply.role = "assistant".into();
    append_message(&db, &session.id, &first_reply, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("user-2", "later prompt", "2026-01-01T00:00:03Z"),
        None,
    )
    .unwrap();
    let mut later_reply = user_msg("assistant-2", "later reply", "2026-01-01T00:00:04Z");
    later_reply.role = "assistant".into();
    append_message(&db, &session.id, &later_reply, None).unwrap();

    let context = auto_title_context(&db, &session.id).unwrap().unwrap();
    assert_eq!(context.session_id, session.id);
    assert_eq!(context.expected_title, "New task");
    assert_eq!(context.user_prompt, "p".repeat(1_000));
    assert_eq!(context.assistant_reply, Some("r".repeat(500)));
    assert_eq!(context.model_key.as_deref(), Some("provider/model"));
}

#[test]
fn automatic_title_compare_and_set_respects_manual_and_stale_titles() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    assert!(set_automatic_session_title(&db, &session.id, "New task", "Generated").unwrap());
    assert!(auto_title_context(&db, &session.id).unwrap().is_none());
    assert!(!set_automatic_session_title(&db, &session.id, "New task", "Stale").unwrap());

    let manual = create_session(&db, None, None, None, None, None).unwrap();
    assert!(rename_session(&db, &manual.id, "Picked by user").unwrap());
    assert!(!set_automatic_session_title(&db, &manual.id, "New task", "Generated").unwrap());
    assert_eq!(
        get_session(&db, &manual.id).unwrap().unwrap().summary.title,
        "Picked by user"
    );
}

#[test]
fn create_session_returns_canonical_project_path() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
    let spelling_with_trailing_slash = format!("{}/", project.display());

    let session = create_session(
        &db,
        None,
        None,
        None,
        None,
        Some(spelling_with_trailing_slash),
    )
    .unwrap();

    let canonical = simple_canonicalize(&project)
        .unwrap()
        .to_string_lossy()
        .replace('\\', "/");
    assert_eq!(session.project_path.as_deref(), Some(canonical.as_str()));
    assert_eq!(
        get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .summary
            .project_path
            .as_deref(),
        Some(canonical.as_str())
    );
}

#[test]
fn import_session_is_idempotent_and_preserves_timestamps() {
    let db = test_db();
    let summary = SessionSummary {
        id: "import-claude-code-abc".into(),
        title: "Imported".into(),
        message_count: 1,
        project_path: Some("/tmp/proj".into()),
        model_id: None,
        provider_id: None,
        mode: "agent".into(),
        thinking_level: "off".into(),
        permission_mode: "inherit".into(),
        // Ownership is derived from `task_runs`, so an import is never one.
        scheduled_run: false,
        fast_mode: false,
        agent_engine: None,
        worktree: None,
        managed_by_plugin: None,
        side_chat: None,
        created_at: "2025-01-01T00:00:00Z".into(),
        updated_at: "2025-01-02T00:00:00Z".into(),
    };
    let messages = vec![user_msg("m1", "hello", "2025-01-01T00:00:01Z")];

    assert!(import_session(&db, &summary, &messages).unwrap());
    // Re-import of the same id is skipped.
    assert!(!import_session(&db, &summary, &messages).unwrap());

    let detail = get_session(&db, &summary.id).unwrap().unwrap();
    // Timestamps are stored as ms and re-emitted as RFC3339: compare instants.
    assert_eq!(
        ts_to_ms(&detail.summary.created_at),
        ts_to_ms("2025-01-01T00:00:00Z")
    );
    assert_eq!(
        ts_to_ms(&detail.summary.updated_at),
        ts_to_ms("2025-01-02T00:00:00Z")
    );
    assert_eq!(detail.summary.project_path.as_deref(), Some("/tmp/proj"));
    assert_eq!(detail.messages.len(), 1);
    assert_eq!(detail.messages[0].content, "hello");
    let projects = db.list_projects().unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].path, "/tmp/proj");

    let source: Option<String> = db
        .conn()
        .query_row(
            "SELECT source FROM sessions WHERE id = ?1",
            params![summary.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(source.as_deref(), Some("claude-code"));
}

#[test]
fn import_materializes_unique_projects_but_keeps_pathless_sessions_temporary() {
    let db = test_db();
    let base = SessionSummary {
        id: "import-codex-one".into(),
        title: "Imported".into(),
        message_count: 0,
        project_path: Some("/tmp/project/".into()),
        model_id: None,
        provider_id: None,
        mode: "agent".into(),
        thinking_level: "off".into(),
        permission_mode: "inherit".into(),
        // Ownership is derived from `task_runs`, so an import is never one.
        scheduled_run: false,
        fast_mode: false,
        agent_engine: None,
        worktree: None,
        managed_by_plugin: None,
        side_chat: None,
        created_at: "2025-01-01T00:00:00Z".into(),
        updated_at: "2025-01-01T00:00:00Z".into(),
    };
    assert!(import_session(&db, &base, &[]).unwrap());

    let mut same_project = base.clone();
    same_project.id = "import-codex-two".into();
    same_project.project_path = Some("/tmp/project".into());
    assert!(import_session(&db, &same_project, &[]).unwrap());

    let mut temporary = base.clone();
    temporary.id = "import-codex-temporary".into();
    temporary.project_path = Some("   ".into());
    assert!(import_session(&db, &temporary, &[]).unwrap());

    let projects = db.list_projects().unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].path, "/tmp/project");
    assert_eq!(
        get_session(&db, &temporary.id)
            .unwrap()
            .unwrap()
            .summary
            .project_path,
        None
    );
}

#[test]
fn subagent_attribution_roundtrips() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, Some("/tmp/x".into())).unwrap();
    let mut assistant = user_msg("m1", "Found it.", "2025-05-01T00:00:00Z");
    assistant.role = "assistant".into();
    assistant.parent_tool_call_id = Some("task-1".into());
    assistant.agent_name = Some("explorer".into());
    append_message(&db, &session.id, &assistant, None).unwrap();

    let mut tool = user_msg("m2", "ok", "2025-05-01T00:00:01Z");
    tool.role = "tool".into();
    tool.tool_name = Some("Read".into());
    tool.tool_call_id = Some("child-read".into());
    tool.tool_status = Some("success".into());
    tool.parent_tool_call_id = Some("task-1".into());
    tool.agent_name = Some("explorer".into());
    append_message(&db, &session.id, &tool, None).unwrap();

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    for message in &detail.messages {
        assert_eq!(message.parent_tool_call_id.as_deref(), Some("task-1"));
        assert_eq!(message.agent_name.as_deref(), Some("explorer"));
    }
    // A row without attribution stays unattributed rather than inheriting one.
    append_message(
        &db,
        &session.id,
        &user_msg("m3", "next", "2025-05-01T00:00:02Z"),
        None,
    )
    .unwrap();
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages[2].parent_tool_call_id, None);
    assert_eq!(detail.messages[2].agent_name, None);
}

#[test]
fn append_and_roundtrip_tool_message() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, Some("/tmp/x".into())).unwrap();
    assert_eq!(session.message_count, 0);
    append_message(
        &db,
        &session.id,
        &user_msg("m1", "写一个文件", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let tool = UiMessage {
        id: "m2".into(),
        role: "tool".into(),
        content: "ok".into(),
        command: None,
        skill_mentions: None,
        agent_mentions: None,
        attachments: None,
        voice_origin: None,
        steering: None,
        created_at: "2025-05-01T00:00:02Z".into(),
        thinking: None,
        status: Some("complete".into()),
        model_id: None,
        provider_id: None,
        engine_origin: None,
        usage: None,
        response_duration_ms: None,
        response_output_tokens: None,
        error: None,
        revision_root_id: None,
        revision_count: None,
        active_revision: None,
        tool_name: Some("Write".into()),
        tool_call_id: Some("c1".into()),
        tool_status: Some("success".into()),
        tool_args: Some(json!({ "path": "a.txt" })),
        tool_result: Some(json!({ "ok": true })),
        tool_completed_at: Some("2025-05-01T00:00:03Z".into()),
        tool_duration_ms: Some(1_000),
        is_error: None,
        parent_tool_call_id: None,
        nested_parent_tool_call_id: None,
        agent_name: None,
        hosted_search: None,
        model_system: None,
        provider_replay: None,
        session_message: None,
    };
    append_message(&db, &session.id, &tool, None).unwrap();
    // Host recovery may replay the Electron persistence outbox; a message
    // id must make that replay a no-op.
    append_message(&db, &session.id, &tool, None).unwrap();

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages.len(), 2);
    assert_eq!(detail.summary.message_count, 2);
    let m2 = &detail.messages[1];
    assert_eq!(m2.role, "tool");
    assert_eq!(m2.tool_name.as_deref(), Some("Write"));
    assert_eq!(m2.tool_call_id.as_deref(), Some("c1"));
    assert_eq!(m2.tool_status.as_deref(), Some("success"));
    assert_eq!(m2.tool_args, Some(json!({ "path": "a.txt" })));
    assert_eq!(m2.tool_result, Some(json!({ "ok": true })));
    assert_eq!(
        m2.tool_completed_at.as_deref(),
        Some("2025-05-01T00:00:03Z")
    );
    assert_eq!(m2.tool_duration_ms, Some(1_000));
    assert_eq!(m2.content, "ok");
    assert_eq!(m2.status.as_deref(), Some("complete"));

    let mut review_tool = tool.clone();
    review_tool.tool_result = Some(json!({
        "ok": true,
        "details": {
            "root": "workspace",
            "review": {
                "snapshotId": "snapshot-1",
                "state": "active"
            }
        }
    }));
    replace_messages(
        &db,
        &session.id,
        &[
            user_msg("m1", "写一个文件", "2025-05-01T00:00:00Z"),
            review_tool,
        ],
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("m3", "继续", "2025-05-01T00:00:04Z"),
        None,
    )
    .unwrap();
    let transcript = db
        .data_dir()
        .join("sessions")
        .join(format!("{}.jsonl", session.id));
    let before_review_update = std::fs::read(&transcript).unwrap();
    assert!(update_tool_review_state(&db, &session.id, "m2", "snapshot-1", "rolledBack",).unwrap());
    let after_review_update = std::fs::read(&transcript).unwrap();
    assert!(
        after_review_update.starts_with(&before_review_update),
        "review state updates must append instead of rewriting retained history"
    );
    assert!(after_review_update.len() - before_review_update.len() < 256);
    assert!(update_tool_review_state(&db, &session.id, "m2", "snapshot-1", "rolledBack").unwrap());
    for (message_id, snapshot_id) in [
        ("missing", "snapshot-1"),
        ("m2", "wrong"),
        ("m1", "snapshot-1"),
    ] {
        assert!(
            !update_tool_review_state(&db, &session.id, message_id, snapshot_id, "rolledBack")
                .unwrap()
        );
    }
    assert_eq!(std::fs::read(&transcript).unwrap(), after_review_update);
    let updated = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(updated.summary.message_count, 3);
    assert_eq!(
        updated
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        vec!["m1", "m2", "m3"]
    );
    assert_eq!(
        updated.messages[1].tool_result,
        Some(json!({
            "ok": true,
            "details": {
                "root": "workspace",
                "review": {
                    "snapshotId": "snapshot-1",
                    "state": "rolledBack"
                }
            }
        }))
    );

    // seq allocation is monotonic per session.
    let last_seq: i64 = db
        .conn()
        .query_row(
            "SELECT last_seq FROM sessions WHERE id = ?1",
            params![session.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(last_seq, 3);
}

#[test]
fn truncate_from_folds_review_state_into_the_retained_prefix() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut tool = user_msg("review-tool", "written", "2025-05-01T00:00:01Z");
    tool.role = "tool".into();
    tool.tool_call_id = Some("review-call".into());
    tool.tool_name = Some("Write".into());
    tool.tool_result = Some(json!({"details": {"review": {
        "snapshotId": "snapshot-1", "state": "active"
    }}}));
    for message in [
        user_msg("root", "write", "2025-05-01T00:00:00Z"),
        tool,
        user_msg("later-root", "regenerate", "2025-05-01T00:00:02Z"),
    ] {
        append_message(&db, &session.id, &message, None).unwrap();
    }
    assert!(
        update_tool_review_state(&db, &session.id, "review-tool", "snapshot-1", "rolledBack")
            .unwrap()
    );
    truncate_from(&db, &session.id, Some("later-root"), None).unwrap();
    let raw = std::fs::read_to_string(
        db.data_dir()
            .join("sessions")
            .join(format!("{}.jsonl", session.id)),
    )
    .unwrap();
    let lines = raw
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert!(!lines.iter().any(|line| line["type"] == "tool_review_state"));
    let stored_tool = lines
        .iter()
        .find(|line| line["id"] == "review-tool")
        .unwrap();
    assert_eq!(
        stored_tool["blocks"][0]["result"]["details"]["review"]["state"],
        "rolledBack"
    );
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect::<Vec<_>>(),
        ["root", "review-tool"]
    );
    assert_eq!(
        detail.messages[1].tool_result.as_ref().unwrap()["details"]["review"]["state"],
        "rolledBack"
    );
}

#[test]
fn tool_review_state_survives_fork_revision_activation_and_deletion() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut tool = user_msg("review-tool", "written", "2025-05-01T00:00:01Z");
    tool.role = "tool".into();
    tool.tool_call_id = Some("review-call".into());
    tool.tool_name = Some("Write".into());
    tool.tool_result = Some(json!({"details": {"review": {
        "snapshotId": "snapshot-1", "state": "active"
    }}}));
    let mut answer = user_msg("answer", "done", "2025-05-01T00:00:02Z");
    answer.role = "assistant".into();
    for message in [
        user_msg("root", "write", "2025-05-01T00:00:00Z"),
        tool,
        answer,
    ] {
        append_message(&db, &session.id, &message, None).unwrap();
    }
    assert!(
        update_tool_review_state(&db, &session.id, "review-tool", "snapshot-1", "rolledBack")
            .unwrap()
    );
    let assert_rolled_back = |messages: &[UiMessage]| {
        let tool = messages
            .iter()
            .find(|message| message.role == "tool")
            .unwrap();
        assert_eq!(
            tool.tool_result.as_ref().unwrap()["details"]["review"]["state"],
            "rolledBack"
        );
    };
    let ForkSessionResult::Created(child) =
        fork_session_through(&db, &session.id, None, None).unwrap()
    else {
        panic!("fork must succeed");
    };
    assert_rolled_back(&child.messages);

    truncate_from(&db, &session.id, Some("root"), None).unwrap();
    let mut replacement = user_msg("other-root", "new variant", "2025-05-01T00:00:03Z");
    replacement.revision_root_id = Some("root".into());
    replacement.revision_count = Some(2);
    replacement.active_revision = Some(2);
    append_message(&db, &session.id, &replacement, None).unwrap();
    let restored = activate_message_revision_canonical(&db, &session.id, "root", 1).unwrap();
    assert_rolled_back(&restored);
    assert!(delete_message(&db, &session.id, "answer").unwrap().deleted);
    let path = db.data_dir().join("test.sqlite");
    drop(db);
    let reopened = Database::open(&path).unwrap();
    assert_rolled_back(
        &get_session(&reopened, &session.id)
            .unwrap()
            .unwrap()
            .messages,
    );
    assert_rolled_back(
        &get_session(&reopened, &child.summary.id)
            .unwrap()
            .unwrap()
            .messages,
    );
}

#[test]
fn delegation_settlement_updates_only_its_running_snapshot() {
    let db = test_db();
    let first = create_session(&db, None, None, None, None, None).unwrap();
    let second = create_session(&db, None, None, None, None, None).unwrap();
    let mut task = user_msg("task-shared-id", "partial", "2026-10-05T00:00:00Z");
    task.role = "tool".into();
    task.tool_name = Some("Task".into());
    task.tool_call_id = Some(task.id.clone());
    task.tool_args = Some(json!({"agent": "explorer"}));
    task.tool_result =
        Some(json!({"details": {"delegationId": "delegate-A", "status": "running"}}));
    append_message(&db, &first.id, &task, None).unwrap();
    append_message(&db, &second.id, &task, None).unwrap();
    let mut stopped = task.clone();
    stopped.tool_result =
        Some(json!({"details": {"delegationId": "delegate-A", "status": "stopped"}}));
    stopped.tool_args = Some(json!({"agent": "changed"}));
    append_message(&db, &second.id, &stopped, None).unwrap();
    // Late replay cannot reopen a settled delegation, including namespaced IDs.
    append_message(&db, &second.id, &task, None).unwrap();
    let read = |id: &str| get_session(&db, id).unwrap().unwrap().messages;
    assert_eq!(read(&second.id).len(), 1);
    assert_eq!(read(&second.id)[0].tool_result, stopped.tool_result);
    assert_eq!(read(&second.id)[0].tool_args, task.tool_args);
    assert_eq!(read(&first.id)[0].tool_result, task.tool_result);
    let mut foreign = stopped.clone();
    foreign.tool_result =
        Some(json!({"details": {"delegationId": "different", "status": "stopped"}}));
    append_message(&db, &first.id, &foreign, None).unwrap();
    assert_eq!(read(&first.id)[0].tool_result, task.tool_result);
    append_message(&db, &first.id, &stopped, None).unwrap();
    append_message(&db, &first.id, &task, None).unwrap();
    assert_eq!(read(&first.id)[0].tool_result, stopped.tool_result);
}

#[test]
fn append_message_remaps_ids_owned_by_another_session() {
    let db = test_db();
    let first = create_session(&db, None, None, None, None, None).unwrap();
    let second = create_session(&db, None, None, None, None, None).unwrap();
    let colliding = user_msg("call_421522", "first", "2026-09-16T15:42:41Z");
    append_message(&db, &first.id, &colliding, None).unwrap();
    append_message(&db, &second.id, &colliding, None).unwrap();

    let first_detail = get_session(&db, &first.id).unwrap().unwrap();
    let second_detail = get_session(&db, &second.id).unwrap().unwrap();
    assert_eq!(first_detail.messages[0].id, "call_421522");
    assert_eq!(
        second_detail.messages[0].id,
        format!("{}:call_421522", second.id)
    );
    assert_eq!(second_detail.messages[0].content, "first");

    append_message(&db, &second.id, &colliding, None).unwrap();
    assert_eq!(
        get_session(&db, &second.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        1
    );
    assert_eq!(
        transcripts::read_transcript(db.data_dir(), &second.id)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn append_message_does_not_duplicate_a_unique_failed_jsonl_leftover() {
    let db = test_db();
    let first = create_session(&db, None, None, None, None, None).unwrap();
    let second = create_session(&db, None, None, None, None, None).unwrap();
    let colliding = user_msg("call_421522", "leftover", "2026-09-16T15:42:41Z");
    append_message(&db, &first.id, &colliding, None).unwrap();
    let (record, _) = ui_to_record(&colliding);
    transcripts::append_message(db.data_dir(), &second.id, &second.created_at, &record).unwrap();
    append_message(&db, &second.id, &colliding, None).unwrap();
    assert_eq!(
        transcripts::read_transcript(db.data_dir(), &second.id)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        get_session(&db, &second.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        1
    );
}

#[test]
fn restore_orphaned_session_remaps_ids_owned_by_another_session() {
    let db = test_db();
    let first = create_session(&db, None, None, None, None, None).unwrap();
    let second = create_session(&db, None, None, None, None, None).unwrap();
    let colliding = user_msg("call_421522", "orphan", "2026-09-16T15:42:41Z");
    append_message(&db, &first.id, &colliding, None).unwrap();
    let (record, _) = ui_to_record(&colliding);
    transcripts::append_message(db.data_dir(), &second.id, &second.created_at, &record).unwrap();
    db.conn()
        .execute("DELETE FROM sessions WHERE id = ?1", params![second.id])
        .unwrap();
    assert!(restore_orphaned_session(&db, &second.id).unwrap());
    let restored = get_session(&db, &second.id).unwrap().unwrap();
    assert_eq!(restored.messages.len(), 1);
    assert_eq!(
        restored.messages[0].id,
        format!("{}:call_421522", second.id)
    );
    assert_eq!(
        get_session(&db, &first.id).unwrap().unwrap().messages[0].id,
        "call_421522"
    );
}

#[test]
fn user_attachments_roundtrip_as_canonical_blocks() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut user = user_msg("image-1", "这是什么", "2025-05-01T00:00:00Z");
    user.attachments = Some(vec![MessageAttachment {
        kind: "image".into(),
        name: "image.png".into(),
        reference: "attachments/abc123".into(),
        mime_type: Some("image/png".into()),
        size: Some(42),
        text: None,
        inline_path: Some("@/scratch/pasted/image.png".into()),
    }]);

    append_message(&db, &session.id, &user, None).unwrap();

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages[0].attachments, user.attachments);
    assert_eq!(detail.messages[0].content, "这是什么");

    let record = transcripts::read_transcript(db.data_dir(), &session.id)
        .unwrap()
        .into_iter()
        .find(|record| record.id == user.id)
        .expect("attachment message record");
    let blocks = record.blocks;
    assert_eq!(blocks[1]["type"], "attachment");
    assert_eq!(blocks[1]["ref"], "attachments/abc123");
    assert_eq!(blocks[1]["inlinePath"], "@/scratch/pasted/image.png");
    assert!(blocks[1].get("data").is_none());
}

#[test]
fn a_window_over_a_duplicated_id_stays_complete_and_reaches_the_head() {
    // Physical lines can exceed distinct messages: a retried append leaves
    // one id on two lines and reads dedupe keep-last. A window is therefore
    // allowed to return fewer messages than its limit, and what matters is
    // that paging still covers every message exactly once.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for index in 0..4 {
        append_message(
            &db,
            &session.id,
            &user_msg(
                &format!("m{index}"),
                &format!("body {index}"),
                "2025-05-01T00:00:00Z",
            ),
            None,
        )
        .unwrap();
    }
    // Duplicate an *older* line so the duplicate pair straddles a page edge.
    let (record, _) = ui_to_record(&user_msg("m1", "body 1 retried", "2025-05-01T00:00:01Z"));
    transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &record)
        .unwrap();

    let mut collected: Vec<String> = Vec::new();
    let mut before: Option<i64> = None;
    loop {
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: None,
                message_before: before,
                message_limit: Some(2),
                content_limit: None,
            },
        )
        .unwrap()
        .unwrap();
        let mut ids: Vec<String> = page.messages.iter().map(|m| m.id.clone()).collect();
        ids.append(&mut collected);
        collected = ids;
        let start = page.message_start.unwrap();
        if start == 0 || page.has_more_before != Some(true) {
            break;
        }
        before = Some(start);
    }
    // Every message stays reachable by paging, which is the guarantee that
    // matters: the pre-change clamp against `last_seq` dropped the newest
    // ones entirely.
    for id in ["m0", "m1", "m2", "m3"] {
        assert!(
            collected.iter().any(|seen| seen == id),
            "missing {id} in {collected:?}"
        );
    }
    // The retried line is physically last, so it is the newest line the tail
    // window returns; the keep-last content wins and the renderer merges the
    // two sightings of that id. A page is always internally deduplicated.
    let newest = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_around: None,
            message_before: None,
            message_limit: Some(2),
            content_limit: None,
        },
    )
    .unwrap()
    .unwrap();
    let newest_ids: Vec<&str> = newest.messages.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(newest_ids, ["m3", "m1"]);
    assert_eq!(newest.messages[1].content, "body 1 retried");
    // An uncapped read still collapses the pair to one message.
    let whole = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(whole.messages.len(), 4);
}

#[test]
fn bounded_reads_use_physical_line_positions_not_the_dedup_counter() {
    // A retried append leaves the same message id on two file lines. The
    // index counter (`last_seq`) counts it once, so a window clamped
    // against that counter cut one line short and hid the newest message.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for index in 0..4 {
        append_message(
            &db,
            &session.id,
            &user_msg(
                &format!("m{index}"),
                &format!("body {index}"),
                "2025-05-01T00:00:00Z",
            ),
            None,
        )
        .unwrap();
    }
    // Append one line straight to the file, as a crash between the durable
    // file append and its index commit does. `last_seq` stays at 4 while the
    // file holds 5 message lines, and it never catches up.
    let (record, _) = ui_to_record(&user_msg("m4", "newest", "2025-05-01T00:00:04Z"));
    transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &record)
        .unwrap();
    let last_seq: i64 = db
        .conn()
        .query_row(
            "SELECT last_seq FROM sessions WHERE id = ?1",
            params![session.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(last_seq, 4);

    let page = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_around: None,
            message_before: None,
            message_limit: Some(2),
            content_limit: None,
        },
    )
    .unwrap()
    .unwrap();
    // Clamping the window to `last_seq` used to cut the newest line off the
    // tail, so the message existed on disk but never reached the renderer.
    let ids: Vec<&str> = page.messages.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, ["m3", "m4"]);
    assert_eq!(page.has_more_before, Some(true));

    // Paging backwards from the reported start reaches the true head
    // without skipping a message.
    let mut seen: Vec<String> = page.messages.iter().map(|m| m.id.clone()).collect();
    let mut start = page.message_start.unwrap();
    while start > 0 {
        let older = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: None,
                message_before: Some(start),
                message_limit: Some(2),
                content_limit: None,
            },
        )
        .unwrap()
        .unwrap();
        let mut ids: Vec<String> = older.messages.iter().map(|m| m.id.clone()).collect();
        ids.append(&mut seen);
        seen = ids;
        start = older.message_start.unwrap();
    }
    assert_eq!(seen, ["m0", "m1", "m2", "m3", "m4"]);
}

#[test]
fn a_replaced_message_keeps_its_position_for_an_around_window() {
    // A branch stamp and a terminal steering snapshot both rewrite one
    // existing message through `transcripts::update_message`. That call
    // splices the line where it stands. Writing the replacement at the end
    // of the file instead would still resolve the *content* — reads dedupe
    // keep-last — but it would move the line, and an `around` window is
    // centred on a physical position, so a search jump to an updated message
    // would open on the tail of the session. This pins the geometry, not
    // just the text.
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for index in 0..12 {
        append_message(
            &db,
            &session.id,
            &user_msg(
                &format!("m{index}"),
                &format!("body {index}"),
                "2025-05-01T00:00:00Z",
            ),
            None,
        )
        .unwrap();
    }
    let replaced = user_msg("m5", "body 5 newest snapshot", "2025-05-01T00:00:00Z");
    let (record, _) = ui_to_record(&replaced);
    assert!(transcripts::update_message(db.data_dir(), &session.id, &record).unwrap());

    let page = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_around: Some("m5".to_string()),
            message_before: None,
            message_limit: Some(4),
            content_limit: None,
        },
    )
    .unwrap()
    .unwrap();
    let ids: Vec<&str> = page.messages.iter().map(|m| m.id.as_str()).collect();
    assert!(
        ids.contains(&"m5"),
        "the anchor must be inside its own window: {ids:?}"
    );
    // Numeric, not lexicographic: "m10" < "m5" as strings, which would let
    // a tail-window regression through.
    let index_of = |id: &str| id.strip_prefix('m').and_then(|n| n.parse::<usize>().ok());
    assert!(
        ids.iter().any(|id| index_of(id).is_some_and(|n| n < 5)),
        "messages before the anchor must stay reachable: {ids:?}"
    );
    assert!(
        ids.iter().any(|id| index_of(id).is_some_and(|n| n > 5)),
        "messages after the anchor must stay reachable: {ids:?}"
    );
    assert_eq!(
        page.has_more_after,
        Some(true),
        "an anchor in the middle of the history is not the end of the session"
    );
    assert_eq!(
        page.messages
            .iter()
            .find(|message| message.id == "m5")
            .unwrap()
            .content,
        "body 5 newest snapshot"
    );
}

#[test]
fn bounded_session_reads_page_history_and_cap_display_content() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("m1", "old", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("m2", &"x".repeat(80_000), "2025-05-01T00:00:01Z"),
        None,
    )
    .unwrap();

    let page = get_session_with_options(
        &db,
        &session.id,
        SessionReadOptions {
            message_around: None,
            message_before: None,
            message_limit: Some(1),
            content_limit: Some(128),
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(page.message_start, Some(1));
    assert_eq!(page.has_more_before, Some(true));
    assert_eq!(page.messages.len(), 1);
    assert!(page.messages[0].content.len() < 256);
    assert!(page.messages[0].content.contains("truncated for display"));

    let full = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(full.messages[1].content.len(), 80_000);
}

#[test]
fn nested_lineage_roundtrips_independently_of_legacy_task_parent() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for (id, task, nested) in [
        ("legacy", Some("task-1"), None),
        ("nested-root", None, Some("code-root")),
        ("nested-delegate", Some("task-1"), Some("code-child")),
    ] {
        let mut message = user_msg(id, "result", "2026-09-30T00:00:00Z");
        message.role = "assistant".into();
        message.parent_tool_call_id = task.map(str::to_owned);
        message.nested_parent_tool_call_id = nested.map(str::to_owned);
        append_message(&db, &session.id, &message, None).unwrap();
    }
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        detail.messages[0].parent_tool_call_id.as_deref(),
        Some("task-1")
    );
    assert_eq!(detail.messages[0].nested_parent_tool_call_id, None);
    assert_eq!(detail.messages[1].parent_tool_call_id, None);
    assert_eq!(
        detail.messages[1].nested_parent_tool_call_id.as_deref(),
        Some("code-root")
    );
    assert_eq!(
        detail.messages[2].parent_tool_call_id.as_deref(),
        Some("task-1")
    );
    assert_eq!(
        detail.messages[2].nested_parent_tool_call_id.as_deref(),
        Some("code-child")
    );
}

#[test]
fn usage_accounting_roundtrips_without_rewriting_legacy_tokens() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let fixtures = [
        json!({"inputTokens": 12, "outputTokens": 3, "totalTokens": 15}),
        json!({
            "inputTokens": 12, "outputTokens": 3, "totalTokens": 15,
            "operationId": "request-1", "usageOrigin": "pi",
            "providerId": "physical-account", "modelId": "physical-model",
            "costStatus": "reported", "aggregation": "operation",
            "cost": {"input": 0.12, "output": 0.03, "cacheRead": 0, "cacheWrite": 0, "total": 0.15}
        }),
        json!({
            "inputTokens": 12, "outputTokens": 3, "totalTokens": 15,
            "costStatus": "unknown", "aggregation": "aggregate",
            "operations": [
                {"operationId": "child-1", "usageOrigin": "pi", "inputTokens": 10, "outputTokens": 2, "totalTokens": 12, "costStatus": "unknown"},
                {"operationId": "classifier-1", "usageOrigin": "pi", "inputTokens": 2, "outputTokens": 1, "totalTokens": 3, "costStatus": "estimated", "cost": {"input": 0.2, "output": 0.1, "cacheRead": 0, "cacheWrite": 0, "total": 0.3}}
            ]
        }),
    ];
    for (index, usage) in fixtures.iter().enumerate() {
        let mut message = user_msg(&format!("usage-{index}"), "answer", "2026-09-30T00:00:00Z");
        message.role = "assistant".into();
        message.usage = Some(serde_json::from_value(usage.clone()).unwrap());
        append_message(&db, &session.id, &message, None).unwrap();
        // Replayed message_end replaces a row; it must not duplicate usage.
        append_message(&db, &session.id, &message, None).unwrap();
    }
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages.len(), fixtures.len());
    for (message, expected) in detail.messages.iter().zip(fixtures) {
        assert_eq!(json!(message.usage), expected);
    }
}

#[test]
fn assistant_thinking_roundtrips_as_canonical_blocks() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let assistant = UiMessage {
        id: "assistant-1".into(),
        role: "assistant".into(),
        content: "final answer".into(),
        command: None,
        skill_mentions: None,
        agent_mentions: None,
        attachments: None,
        voice_origin: None,
        steering: None,
        created_at: "2025-05-01T00:00:01Z".into(),
        thinking: Some("first plan\nsecond plan".into()),
        status: Some("complete".into()),
        model_id: Some("model-1".into()),
        provider_id: Some("provider-1".into()),
        engine_origin: None,
        usage: Some(MessageUsage {
            input_tokens: 12,
            output_tokens: 34,
            cache_read_tokens: Some(2),
            cache_write_tokens: None,
            reasoning_tokens: Some(5),
            total_tokens: 48,
            accounting: serde_json::Map::new(),
        }),
        response_duration_ms: Some(2_000),
        response_output_tokens: Some(34),
        error: None,
        revision_root_id: None,
        revision_count: None,
        active_revision: None,
        tool_name: None,
        tool_call_id: None,
        tool_status: None,
        tool_args: None,
        tool_result: None,
        tool_completed_at: None,
        tool_duration_ms: None,
        is_error: None,
        parent_tool_call_id: None,
        nested_parent_tool_call_id: None,
        agent_name: None,
        hosted_search: None,
        model_system: None,
        provider_replay: None,
        session_message: None,
    };
    append_message(&db, &session.id, &assistant, None).unwrap();

    let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    assert_eq!(records.len(), 1);
    let blocks = &records[0].blocks;
    assert_eq!(
        blocks[0],
        json!({
            "type": "thinking",
            "text": "first plan\nsecond plan"
        })
    );
    assert_eq!(
        blocks[1],
        json!({
            "type": "text",
            "text": "final answer"
        })
    );

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        detail.messages[0].thinking.as_deref(),
        Some("first plan\nsecond plan")
    );
    assert_eq!(detail.messages[0].content, "final answer");
    assert_eq!(detail.messages[0].model_id.as_deref(), Some("model-1"));
    assert_eq!(
        detail.messages[0].provider_id.as_deref(),
        Some("provider-1")
    );
    let usage = detail.messages[0].usage.as_ref().expect("usage");
    assert_eq!(usage.input_tokens, 12);
    assert_eq!(usage.output_tokens, 34);
    assert_eq!(usage.cache_read_tokens, Some(2));
    assert_eq!(usage.reasoning_tokens, Some(5));
    assert_eq!(usage.total_tokens, 48);
    assert_eq!(detail.messages[0].response_duration_ms, Some(2_000));
    assert_eq!(detail.messages[0].response_output_tokens, Some(34));
}

#[test]
fn assistant_provider_replay_roundtrips_in_record_meta() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let replay = json!({
        "version": 1,
        "blocks": [
            { "type": "thinking", "length": 3, "signature": "sig-a" },
            { "type": "text", "length": 6 }
        ]
    });
    let assistant: UiMessage = serde_json::from_value(json!({
        "id": "assistant-replay-1",
        "role": "assistant",
        "content": "answer",
        "thinking": "abc",
        "createdAt": "2025-05-01T00:00:01Z",
        "status": "complete",
        "providerReplay": replay,
    }))
    .unwrap();
    let plain: UiMessage = serde_json::from_value(json!({
        "id": "assistant-replay-2",
        "role": "assistant",
        "content": "plain",
        "createdAt": "2025-05-01T00:00:02Z",
        "status": "complete",
    }))
    .unwrap();
    append_message(&db, &session.id, &assistant, None).unwrap();
    append_message(&db, &session.id, &plain, None).unwrap();

    let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    assert_eq!(
        records[0]
            .meta
            .as_ref()
            .and_then(|m| m.get("providerReplay")),
        Some(&replay)
    );
    // Replay data lives in meta only: the visible blocks are unchanged.
    assert_eq!(
        records[0].blocks,
        json!([{ "type": "thinking", "text": "abc" }, { "type": "text", "text": "answer" }])
    );
    assert!(records[1]
        .meta
        .as_ref()
        .and_then(|m| m.get("providerReplay"))
        .is_none());

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages[0].provider_replay, Some(replay));
    assert_eq!(detail.messages[0].thinking.as_deref(), Some("abc"));
    assert_eq!(detail.messages[0].content, "answer");
    assert_eq!(detail.messages[1].provider_replay, None);
}

#[test]
fn assistant_hosted_search_roundtrips_as_canonical_blocks() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let assistant = UiMessage {
        id: "assistant-search-1".into(),
        role: "assistant".into(),
        content: "answer with sources".into(),
        command: None,
        skill_mentions: None,
        agent_mentions: None,
        attachments: None,
        voice_origin: None,
        steering: None,
        created_at: "2025-05-01T00:00:01Z".into(),
        thinking: None,
        status: Some("complete".into()),
        model_id: Some("model-1".into()),
        provider_id: Some("provider-1".into()),
        engine_origin: None,
        usage: None,
        response_duration_ms: None,
        response_output_tokens: None,
        error: None,
        revision_root_id: None,
        revision_count: None,
        active_revision: None,
        tool_name: None,
        tool_call_id: None,
        tool_status: None,
        tool_args: None,
        tool_result: None,
        tool_completed_at: None,
        tool_duration_ms: None,
        is_error: None,
        parent_tool_call_id: None,
        nested_parent_tool_call_id: None,
        agent_name: None,
        model_system: None,
        provider_replay: None,
        hosted_search: Some(json!({
            "status": "completed",
            "rounds": [
                {
                    "id": "srvtoolu_01",
                    "status": "completed",
                    "query": "pi-desktop release notes",
                    "sources": [
                        { "url": "https://example.com/a", "title": "A" }
                    ]
                }
            ],
            "replay": [
                {
                    "type": "hostedSearch",
                    "phase": "server_tool_use",
                    "blockId": "srvtoolu_01",
                    "name": "web_search",
                    "input": { "query": "pi-desktop release notes" }
                }
            ]
        })),
        session_message: None,
    };
    append_message(&db, &session.id, &assistant, None).unwrap();

    let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    assert_eq!(records.len(), 1);
    let blocks = &records[0].blocks;
    assert_eq!(
        blocks[0],
        json!({
            "type": "hostedSearch",
            "status": "completed",
            "rounds": [
                {
                    "id": "srvtoolu_01",
                    "status": "completed",
                    "query": "pi-desktop release notes",
                    "sources": [
                        { "url": "https://example.com/a", "title": "A" }
                    ]
                }
            ],
            "replay": [
                {
                    "type": "hostedSearch",
                    "phase": "server_tool_use",
                    "blockId": "srvtoolu_01",
                    "name": "web_search",
                    "input": { "query": "pi-desktop release notes" }
                }
            ]
        })
    );

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        detail.messages[0].hosted_search,
        Some(json!({
            "status": "completed",
            "rounds": [
                {
                    "id": "srvtoolu_01",
                    "status": "completed",
                    "query": "pi-desktop release notes",
                    "sources": [
                        { "url": "https://example.com/a", "title": "A" }
                    ]
                }
            ],
            "replay": [
                {
                    "type": "hostedSearch",
                    "phase": "server_tool_use",
                    "blockId": "srvtoolu_01",
                    "name": "web_search",
                    "input": { "query": "pi-desktop release notes" }
                }
            ]
        }))
    );
    // The additive block must not disturb text reconstruction.
    assert_eq!(detail.messages[0].content, "answer with sources");
}

#[test]
fn assistant_error_roundtrips_in_message_metadata() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut assistant = user_msg("assistant-error", "", "2025-05-01T00:00:01Z");
    assistant.role = "assistant".into();
    assistant.status = Some("error".into());
    assistant.is_error = Some(true);
    assistant.error = Some(json!({
        "code": "MODEL_NOT_CONFIGURED",
        "message": "404: model not found",
        "retriable": false
    }));

    append_message(&db, &session.id, &assistant, None).unwrap();
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    let restored = &detail.messages[0];

    assert_eq!(restored.status.as_deref(), Some("error"));
    assert_eq!(restored.is_error, Some(true));
    assert_eq!(restored.error, assistant.error);
}

#[test]
fn import_and_replace_preserve_thinking() {
    let db = test_db();
    let summary = SessionSummary {
        id: "thinking-import".into(),
        title: "Thinking".into(),
        message_count: 0,
        project_path: None,
        model_id: None,
        provider_id: None,
        mode: "agent".into(),
        thinking_level: "medium".into(),
        permission_mode: "inherit".into(),
        // Ownership is derived from `task_runs`, so an import is never one.
        scheduled_run: false,
        fast_mode: false,
        agent_engine: None,
        worktree: None,
        managed_by_plugin: None,
        side_chat: None,
        created_at: "2025-01-01T00:00:00Z".into(),
        updated_at: "2025-01-01T00:00:00Z".into(),
    };
    let mut message = user_msg("m1", "prompt", "2025-01-01T00:00:01Z");
    message.role = "assistant".into();
    message.thinking = Some("persist me".into());
    assert!(import_session(&db, &summary, &[message.clone()]).unwrap());
    let detail = get_session(&db, &summary.id).unwrap().unwrap();
    assert_eq!(detail.summary.thinking_level, "medium");
    assert_eq!(detail.messages[0].thinking.as_deref(), Some("persist me"));

    let session = create_session(&db, None, None, None, None, None).unwrap();
    message.id = "m2".into();
    replace_messages(&db, &session.id, &[message]).unwrap();
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages[0].thinking.as_deref(), Some("persist me"));
}

#[test]
fn transcript_survives_reopen_from_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("m1", "durable", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    assert!(transcript.exists());

    drop(db);
    let db = Database::open(&path).unwrap();
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages.len(), 1);
    assert_eq!(detail.messages[0].content, "durable");
}

#[test]
fn delete_session_removes_transcript_files() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let root = user_msg("m1", "x", "2025-05-01T00:00:00Z");
    append_message(&db, &session.id, &root, None).unwrap();
    save_message_revision(&db, &session.id, "m1", &[root], true).unwrap();
    let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    let revisions = transcripts::revisions_path(db.data_dir(), &session.id).unwrap();
    assert!(transcript.exists());
    assert!(revisions.exists());

    assert!(delete_session(&db, &session.id).unwrap());
    assert!(!transcript.exists());
    assert!(!revisions.exists());
}

#[test]
fn direct_delete_refuses_a_session_with_a_running_turn() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("m1", "keep while running", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();

    assert!(session_has_running_turn(&db, &session.id).unwrap());
    assert!(!delete_session(&db, &session.id).unwrap());
    assert!(get_session(&db, &session.id).unwrap().is_some());
    assert!(transcript.exists());

    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    assert!(!session_has_running_turn(&db, &session.id).unwrap());
    assert!(delete_session(&db, &session.id).unwrap());
    assert!(!transcript.exists());
}

#[test]
fn missing_session_row_is_restored_from_transcript() {
    let db = test_db();
    let session = create_session(&db, Some("Keep me".into()), None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("u1", "hello world", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("u2", "second", "2025-05-01T00:00:01Z"),
        None,
    )
    .unwrap();
    db.conn()
        .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
        .unwrap();
    assert!(get_session(&db, &session.id).unwrap().is_none());

    assert!(restore_orphaned_session(&db, &session.id).unwrap());
    let restored = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(restored.messages.len(), 2);
    assert_eq!(restored.messages[0].content, "hello world");
    assert_eq!(restored.summary.title, "hello world");
    assert_eq!(restored.summary.message_count, 2);
    assert!(!restore_orphaned_session(&db, &session.id).unwrap());
}

#[test]
fn recover_orphaned_sessions_restores_transcript_files_without_rows() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("u1", "keep", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    db.conn()
        .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
        .unwrap();
    assert_eq!(recover_orphaned_sessions(&db).unwrap(), 1);
    assert!(get_session(&db, &session.id).unwrap().is_some());
    assert_eq!(recover_orphaned_sessions(&db).unwrap(), 0);
}

#[test]
fn append_recreates_a_missing_session_row_so_the_outbox_can_drain() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("u1", "first", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    db.conn()
        .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
        .unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("u2", "queued", "2025-05-01T00:00:01Z"),
        None,
    )
    .unwrap();
    let restored = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(restored.messages.len(), 2);
    assert_eq!(restored.messages[1].content, "queued");
}

#[test]
fn append_creates_a_stub_session_when_the_transcript_is_also_gone() {
    let db = test_db();
    let id = "11111111-2222-4333-8444-555555555555";
    append_message(
        &db,
        id,
        &user_msg("u1", "from outbox", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let restored = get_session(&db, id).unwrap().unwrap();
    assert_eq!(restored.summary.title, "Recovered session");
    assert_eq!(restored.messages[0].content, "from outbox");
}

#[test]
fn side_chat_fork_persists_parent_excerpt_and_can_be_promoted() {
    let db = test_db();
    let parent = create_session(&db, Some("Parent".into()), None, None, None, None).unwrap();
    let mut anchor = user_msg(
        "assistant-anchor",
        "A selected answer excerpt",
        "2025-05-01T00:00:00Z",
    );
    anchor.role = "assistant".into();
    append_message(&db, &parent.id, &anchor, None).unwrap();

    let fork = fork_side_chat_through(
        &db,
        &parent.id,
        "assistant-anchor",
        "A selected answer excerpt",
    )
    .unwrap();
    let ForkSessionResult::Created(child) = fork else {
        panic!("expected side-chat fork");
    };
    assert_eq!(
        child.summary.side_chat,
        Some(SideChatOrigin {
            parent_session_id: parent.id.clone(),
            source_message_id: Some("assistant-anchor".into()),
            excerpt: Some("A selected answer excerpt".into()),
            promoted: false,
        })
    );
    assert!(list_sessions(&db)
        .unwrap()
        .iter()
        .any(|session| session.id == child.summary.id && session.side_chat.is_some()));

    assert!(promote_side_chat(&db, &child.summary.id).unwrap());
    assert!(!promote_side_chat(&db, &child.summary.id).unwrap());
    let promoted = session_summary(&db, &child.summary.id).unwrap().unwrap();
    assert!(promoted.side_chat.unwrap().promoted);

    let invalid = fork_side_chat_through(&db, &parent.id, "assistant-anchor", " ");
    assert!(invalid.is_err());
}

#[test]
fn unanchored_side_chat_forks_the_full_parent_and_persists_optional_origin() {
    let db = test_db();
    let parent = create_session(&db, Some("Parent".into()), None, None, None, None).unwrap();
    let user = user_msg("parent-user", "Parent request", "2025-05-01T00:00:00Z");
    append_message(&db, &parent.id, &user, None).unwrap();
    let mut answer = user_msg("parent-answer", "Parent answer", "2025-05-01T00:00:01Z");
    answer.role = "assistant".into();
    append_message(&db, &parent.id, &answer, None).unwrap();

    let fork = fork_side_chat(&db, &parent.id, Some("Side chat"), None, None).unwrap();
    let ForkSessionResult::Created(child) = fork else {
        panic!("expected side-chat fork");
    };
    assert_eq!(
        child.messages.len(),
        2,
        "an unanchored side chat must inherit the full parent history"
    );
    assert_eq!(child.messages[0].content, "Parent request");
    assert_eq!(child.messages[1].content, "Parent answer");
    assert_eq!(
        child.summary.side_chat,
        Some(SideChatOrigin {
            parent_session_id: parent.id.clone(),
            source_message_id: None,
            excerpt: None,
            promoted: false,
        })
    );

    let reopened = get_session(&db, &child.summary.id).unwrap().unwrap();
    assert_eq!(reopened.summary.side_chat, child.summary.side_chat);
    assert_eq!(reopened.messages.len(), 2);
}

#[test]
fn unanchored_side_chat_rejects_running_parent() {
    let db = test_db();
    let parent = create_session(&db, Some("Parent".into()), None, None, None, None).unwrap();
    let turn = begin_turn(&db, &parent.id, None, None).unwrap();
    let fork = fork_side_chat(&db, &parent.id, None, None, None).unwrap();
    assert!(matches!(fork, ForkSessionResult::Busy));
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
}

#[test]
fn unanchored_side_chat_can_start_from_an_empty_parent() {
    let db = test_db();
    let parent = create_session(&db, Some("Empty parent".into()), None, None, None, None).unwrap();
    let fork = fork_side_chat(&db, &parent.id, None, None, None).unwrap();
    let ForkSessionResult::Created(child) = fork else {
        panic!("expected an empty side-chat fork");
    };
    assert!(child.messages.is_empty());
    assert_eq!(
        child.summary.side_chat,
        Some(SideChatOrigin {
            parent_session_id: parent.id,
            source_message_id: None,
            excerpt: None,
            promoted: false,
        })
    );
}

#[test]
fn deleting_side_chat_parent_releases_child_as_an_ordinary_session() {
    let db = test_db();
    let parent = create_session(&db, Some("Parent".into()), None, None, None, None).unwrap();
    let mut anchor = user_msg(
        "assistant-anchor",
        "A selected answer excerpt",
        "2025-05-01T00:00:00Z",
    );
    anchor.role = "assistant".into();
    append_message(&db, &parent.id, &anchor, None).unwrap();
    let fork = fork_side_chat_through(
        &db,
        &parent.id,
        "assistant-anchor",
        "A selected answer excerpt",
    )
    .unwrap();
    let ForkSessionResult::Created(child) = fork else {
        panic!("expected side-chat fork");
    };

    assert!(delete_session(&db, &parent.id).unwrap());

    let released = session_summary(&db, &child.summary.id).unwrap().unwrap();
    assert_eq!(released.side_chat, None);
    assert!(list_sessions(&db)
        .unwrap()
        .iter()
        .any(|session| session.id == child.summary.id));
    assert!(get_session(&db, &child.summary.id).unwrap().is_some());
}

#[test]
fn get_session_dedupes_retried_file_lines_keep_last() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("m1", "old", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    // Simulate a retried append whose first file line lost its index
    // transaction: the same id lands twice and the newest line wins.
    let (record, _) = ui_to_record(&user_msg("m1", "new", "2025-05-01T00:00:01Z"));
    transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &record)
        .unwrap();

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages.len(), 1);
    assert_eq!(detail.messages[0].content, "new");
}

#[test]
fn replace_messages_resets_stream() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("a", "one", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("b", "two", "2025-05-01T00:00:01Z"),
        None,
    )
    .unwrap();
    replace_messages(
        &db,
        &session.id,
        &[user_msg("c", "compacted", "2025-05-01T00:00:02Z")],
    )
    .unwrap();
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages.len(), 1);
    assert_eq!(detail.messages[0].content, "compacted");
    // Appending after replace continues from the new stream head.
    append_message(
        &db,
        &session.id,
        &user_msg("d", "next", "2025-05-01T00:00:03Z"),
        None,
    )
    .unwrap();
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages.len(), 2);
    assert_eq!(detail.messages[1].content, "next");
}

#[test]
fn fork_index_failure_removes_copied_inputs_and_transcript() {
    let db = test_db();
    let source = create_session(&db, None, None, None, None, None).unwrap();
    let pasted = crate::scratch::session_dir(db.data_dir(), &source.id)
        .unwrap()
        .join("pasted");
    std::fs::create_dir_all(&pasted).unwrap();
    let file = pasted.join("note.txt");
    std::fs::write(&file, "keep source").unwrap();
    append_message(
        &db,
        &source.id,
        &user_msg(
            "input",
            &format!("@{}", file.display()),
            "2025-05-01T00:00:00Z",
        ),
        None,
    )
    .unwrap();
    let files_before = std::fs::read_dir(db.data_dir().join("sessions"))
        .unwrap()
        .count();
    db.conn().execute_batch("CREATE TRIGGER fail_fork BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'injected index failure'); END;").unwrap();
    let result = fork_session_through(&db, &source.id, None, None);
    assert!(result.is_err());
    assert_eq!(
        std::fs::read_dir(db.data_dir().join("sessions"))
            .unwrap()
            .count(),
        files_before
    );
    assert_eq!(
        std::fs::read_dir(crate::scratch::base_dir(db.data_dir()))
            .unwrap()
            .count(),
        1
    );
    assert_eq!(std::fs::read_to_string(file).unwrap(), "keep source");
}

#[test]
fn fork_copies_referenced_visualizations_so_cards_survive_source_deletion() {
    let db = test_db();
    let source = create_session(&db, Some("Charts".into()), None, None, None, None).unwrap();
    let dir = crate::visualizations::session_dir(db.data_dir(), &source.id).unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    let chart = dir.join("chart.html");
    std::fs::write(&chart, "<p>chart</p>").unwrap();
    std::fs::write(dir.join("unused.html"), "<p>unused</p>").unwrap();
    let text = format!("::visualize{}", json!({"path": chart}));
    append_message(
        &db,
        &source.id,
        &UiMessage {
            role: "assistant".into(),
            ..user_msg("viz-1", &text, "2025-05-01T00:00:00Z")
        },
        None,
    )
    .unwrap();
    let ForkSessionResult::Created(child) =
        fork_session_through(&db, &source.id, None, None).unwrap()
    else {
        panic!("expected child")
    };
    let child_dir = crate::visualizations::session_dir(db.data_dir(), &child.summary.id).unwrap();
    let child_chart = child_dir.join("chart.html");
    assert_eq!(
        child.messages[0].content,
        format!("::visualize{}", json!({"path": child_chart}))
    );
    assert!(!child_dir.join("unused.html").exists());
    delete_session(&db, &source.id).unwrap();
    crate::visualizations::remove_session_dir(db.data_dir(), &source.id);
    assert_eq!(
        std::fs::read_to_string(&child_chart).unwrap(),
        "<p>chart</p>"
    );
}

#[test]
fn fork_preserves_referenced_pasted_files_independently() {
    let db = test_db();
    let source = create_session(&db, Some("Attachments".into()), None, None, None, None).unwrap();
    let scratch = crate::scratch::session_dir(db.data_dir(), &source.id).unwrap();
    let pasted = scratch.join("pasted");
    std::fs::create_dir_all(&pasted).unwrap();
    let first = pasted.join("first note.txt");
    let later = pasted.join("later.png");
    std::fs::write(&first, "original reference bytes").unwrap();
    std::fs::write(&later, b"image bytes").unwrap();
    std::fs::write(pasted.join("unused.txt"), "do not copy").unwrap();
    let first_text = format!("Read @\"{}\"", first.display());
    append_message(
        &db,
        &source.id,
        &user_msg("paste-1", &first_text, "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    append_message(
        &db,
        &source.id,
        &user_msg(
            "paste-2",
            &format!("@{}", later.display()),
            "2025-05-01T00:00:01Z",
        ),
        None,
    )
    .unwrap();
    let ForkSessionResult::Created(child) =
        fork_session_through(&db, &source.id, None, Some("paste-1")).unwrap()
    else {
        panic!("expected child")
    };
    let child_scratch = crate::scratch::session_dir(db.data_dir(), &child.summary.id).unwrap();
    let child_file = child_scratch.join("pasted").join("first note.txt");
    assert_eq!(
        std::fs::read_to_string(&child_file).unwrap(),
        "original reference bytes"
    );
    assert_eq!(
        child.messages[0].content,
        format!("Read @\"{}\"", child_file.display())
    );
    assert!(!child_scratch.join("pasted/later.png").exists());
    assert!(!child_scratch.join("pasted/unused.txt").exists());
    assert_eq!(
        get_session(&db, &source.id).unwrap().unwrap().messages[0].content,
        first_text
    );
    delete_session(&db, &source.id).unwrap();
    crate::scratch::remove_session_dir(db.data_dir(), &source.id);
    assert_eq!(
        std::fs::read_to_string(&child_file).unwrap(),
        "original reference bytes"
    );
    assert_eq!(
        get_session(&db, &child.summary.id)
            .unwrap()
            .unwrap()
            .messages[0]
            .content,
        child.messages[0].content
    );
    let ForkSessionResult::Created(grandchild) =
        fork_session_through(&db, &child.summary.id, None, None).unwrap()
    else {
        panic!("expected grandchild")
    };
    let grandchild_file = crate::scratch::session_dir(db.data_dir(), &grandchild.summary.id)
        .unwrap()
        .join("pasted")
        .join("first note.txt");
    assert_eq!(
        std::fs::read_to_string(&grandchild_file).unwrap(),
        "original reference bytes"
    );
    assert_eq!(
        grandchild.messages[0].content,
        format!("Read @\"{}\"", grandchild_file.display())
    );
}

#[test]
fn fork_session_clones_active_transcript_and_configuration() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let source = create_session_with_thinking(
        &db,
        Some("Source".into()),
        Some("chat".into()),
        Some("provider-1".into()),
        Some("model-1".into()),
        Some("/tmp/project".into()),
        Some("high".into()),
    )
    .unwrap();
    configure_session_with_thinking(
        &db,
        &source.id,
        "chat",
        Some("provider-1"),
        Some("model-1"),
        Some("high"),
        Some("auto"),
    )
    .unwrap();

    let mut user = user_msg("user-1", "fork this", "2025-05-01T00:00:00Z");
    user.revision_root_id = Some("user-1".into());
    user.revision_count = Some(2);
    user.active_revision = Some(2);
    let mut tool = user_msg("tool-1", "ok", "2025-05-01T00:00:01Z");
    tool.role = "tool".into();
    tool.tool_name = Some("Read".into());
    tool.tool_call_id = Some("call-1".into());
    tool.tool_status = Some("success".into());
    append_message(&db, &source.id, &user, None).unwrap();
    append_message(&db, &source.id, &tool, None).unwrap();
    save_message_revision(&db, &source.id, "user-1", &[user.clone()], true).unwrap();

    let ForkSessionResult::Created(fork) =
        fork_session_through(&db, &source.id, Some("Source (branch)"), None).unwrap()
    else {
        panic!("expected forked session");
    };
    let source_after = get_session(&db, &source.id).unwrap().unwrap();

    assert_ne!(fork.summary.id, source.id);
    assert_eq!(fork.summary.title, "Source (branch)");
    assert_eq!(fork.summary.project_path, source.project_path);
    assert_eq!(fork.summary.provider_id.as_deref(), Some("provider-1"));
    assert_eq!(fork.summary.model_id.as_deref(), Some("model-1"));
    assert_eq!(fork.summary.mode, "plan");
    assert_eq!(fork.summary.thinking_level, "high");
    assert_eq!(fork.summary.permission_mode, "auto");
    assert_eq!(fork.messages.len(), 2);
    assert_eq!(source_after.messages[0].id, "user-1");
    assert_eq!(
        source_after.messages[1].tool_call_id.as_deref(),
        Some("call-1")
    );
    assert_ne!(fork.messages[0].id, source_after.messages[0].id);
    assert_ne!(fork.messages[1].id, source_after.messages[1].id);
    assert_ne!(
        fork.messages[1].tool_call_id,
        source_after.messages[1].tool_call_id
    );
    assert_eq!(fork.messages[0].content, "fork this");
    assert_eq!(fork.messages[0].revision_root_id, None);
    assert_eq!(fork.messages[0].revision_count, None);
    assert_eq!(fork.messages[0].active_revision, None);
    assert!(list_message_revisions(&db, &fork.summary.id, "user-1")
        .unwrap()
        .is_empty());
    assert!(
        !transcripts::revisions_path(db.data_dir(), &fork.summary.id)
            .unwrap()
            .exists()
    );
    assert!(search_messages(&db, "fork", 10)
        .unwrap()
        .iter()
        .any(|hit| hit.session_id == fork.summary.id));

    append_message(
        &db,
        &fork.summary.id,
        &user_msg("child-only", "continue here", "2025-05-01T00:00:02Z"),
        None,
    )
    .unwrap();
    configure_session_with_thinking(
        &db,
        &fork.summary.id,
        "agent",
        Some("provider-2"),
        Some("model-2"),
        Some("off"),
        Some("ask"),
    )
    .unwrap();
    let source_final = get_session(&db, &source.id).unwrap().unwrap();
    let fork_final = get_session(&db, &fork.summary.id).unwrap().unwrap();
    assert_eq!(source_final.messages.len(), 2);
    assert_eq!(source_final.summary.mode, "plan");
    assert_eq!(source_final.summary.model_id.as_deref(), Some("model-1"));
    assert_eq!(fork_final.messages.len(), 3);
    assert_eq!(fork_final.summary.mode, "agent");
    assert_eq!(fork_final.summary.model_id.as_deref(), Some("model-2"));
    assert_eq!(fork_final.summary.thinking_level, "off");
    assert_eq!(fork_final.summary.permission_mode, "ask");

    drop(db);
    let db = Database::open(&path).unwrap();
    let source_reopened = get_session(&db, &source.id).unwrap().unwrap();
    let fork_reopened = get_session(&db, &fork.summary.id).unwrap().unwrap();
    assert_eq!(source_reopened.messages.len(), 2);
    assert_eq!(fork_reopened.messages.len(), 3);
    assert_eq!(fork_reopened.messages[2].content, "continue here");

    assert!(matches!(
        fork_session_through(&db, "missing", None, None).unwrap(),
        ForkSessionResult::NotFound
    ));
    let turn = begin_turn(&db, &source.id, None, None).unwrap();
    assert!(matches!(
        fork_session_through(&db, &source.id, None, None).unwrap(),
        ForkSessionResult::Busy
    ));
    end_turn(&db, &turn, "aborted", None, None, false).unwrap();
    delete_session(&db, &source.id).unwrap();
    assert!(get_session(&db, &source.id).unwrap().is_none());
    assert_eq!(
        get_session(&db, &fork.summary.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        3
    );
}

#[test]
fn completed_reply_fork_during_later_turn_preserves_the_running_source() {
    let db = test_db();
    let source = create_session(&db, Some("Source".into()), None, None, None, None).unwrap();
    let first = begin_turn(&db, &source.id, None, None).unwrap();
    let mut reply = user_msg("reply", "finished reply", "2025-05-01T00:00:01Z");
    reply.role = "assistant".into();
    append_message(
        &db,
        &source.id,
        &user_msg("first", "first prompt", "2025-05-01T00:00:00Z"),
        Some(&first),
    )
    .unwrap();
    append_message(&db, &source.id, &reply, Some(&first)).unwrap();
    end_turn(&db, &first, "completed", None, None, false).unwrap();
    let running = begin_turn(&db, &source.id, None, None).unwrap();
    // Admission can precede persistence of the next user row.
    let ForkSessionResult::Created(early) =
        fork_session_through(&db, &source.id, None, Some("reply")).unwrap()
    else {
        panic!("completed history should fork during a later turn");
    };
    assert_eq!(early.messages.len(), 2);
    append_message(
        &db,
        &source.id,
        &user_msg("second", "second prompt", "2025-05-01T00:00:02Z"),
        Some(&running),
    )
    .unwrap();
    let mut current = reply.clone();
    current.id = "current".into();
    current.content = "intermediate completed response in a running tool loop".into();
    append_message(&db, &source.id, &current, Some(&running)).unwrap();
    let before = get_session(&db, &source.id).unwrap().unwrap();
    let ForkSessionResult::Created(child) =
        fork_session_through(&db, &source.id, None, Some("reply")).unwrap()
    else {
        panic!("completed history should fork while the source streams");
    };
    assert_eq!(child.messages.len(), 2);
    assert_eq!(child.messages[1].content, "finished reply");
    assert_ne!(child.messages[1].id, "reply");
    assert!(session_has_running_turn(&db, &source.id).unwrap());
    assert!(!session_has_running_turn(&db, &child.summary.id).unwrap());
    assert_eq!(
        get_session(&db, &source.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        before.messages.len()
    );
    for anchor in [
        None,
        Some(""),
        Some("first"),
        Some("second"),
        Some("current"),
    ] {
        assert!(matches!(
            fork_session_through(&db, &source.id, None, anchor).unwrap(),
            ForkSessionResult::Busy
        ));
    }
    assert!(matches!(
        fork_session_through(&db, &source.id, None, Some("missing")).unwrap(),
        ForkSessionResult::NotFound
    ));
    // The original turn can still finish after the child was published.
    current.id = "final".into();
    current.content = "source finished independently".into();
    append_message(&db, &source.id, &current, Some(&running)).unwrap();
    end_turn(&db, &running, "completed", None, None, false).unwrap();
    assert_eq!(
        get_session(&db, &source.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        5
    );
    assert_eq!(
        get_session(&db, &child.summary.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        2
    );
    // A child has no copied turn ids, but its completed history remains forkable.
    let child_turn = begin_turn(&db, &child.summary.id, None, None).unwrap();
    assert!(matches!(
        fork_session_through(&db, &child.summary.id, None, Some(&child.messages[1].id)).unwrap(),
        ForkSessionResult::Created(_)
    ));
    end_turn(&db, &child_turn, "aborted", None, None, false).unwrap();
}

#[test]
fn message_scoped_fork_stops_at_selected_assistant_response() {
    let db = test_db();
    let source = create_session(&db, Some("Source".into()), None, None, None, None).unwrap();
    let mut assistant_a = user_msg("assistant-a", "first response", "2025-05-01T00:00:01Z");
    assistant_a.role = "assistant".into();
    let mut assistant_b = user_msg("assistant-b", "second response", "2025-05-01T00:00:03Z");
    assistant_b.role = "assistant".into();
    for message in [
        user_msg("user-a", "first prompt", "2025-05-01T00:00:00Z"),
        assistant_a,
        user_msg("user-b", "second prompt", "2025-05-01T00:00:02Z"),
        assistant_b,
    ] {
        append_message(&db, &source.id, &message, None).unwrap();
    }

    let ForkSessionResult::Created(fork) = fork_session_through(
        &db,
        &source.id,
        Some("Response branch"),
        Some("assistant-a"),
    )
    .unwrap() else {
        panic!("expected message-scoped fork");
    };

    assert_eq!(fork.messages.len(), 2);
    assert_eq!(fork.messages[0].content, "first prompt");
    assert_eq!(fork.messages[1].content, "first response");
    assert_ne!(fork.messages[1].id, "assistant-a");
    assert_eq!(
        get_session(&db, &source.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        4
    );
    assert!(matches!(
        fork_session_through(&db, &source.id, None, Some("missing")).unwrap(),
        ForkSessionResult::NotFound
    ));
}

#[test]
fn turns_lifecycle() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
    let ended = end_turn(
        &db,
        &turn,
        "completed",
        None,
        Some(&json!({ "inputTokens": 10, "outputTokens": 20 })),
        true,
    )
    .unwrap();
    assert!(ended.updated);
    assert_eq!(ended.notification.unwrap().kind, "task.completed");
    // Ending twice is a no-op.
    let duplicate = end_turn(&db, &turn, "completed", None, None, true).unwrap();
    assert!(!duplicate.updated);
    assert!(duplicate.notification.is_none());
    let (status, input, output): (String, i64, i64) = db
        .conn()
        .query_row(
            "SELECT status, input_tokens, output_tokens FROM turns WHERE id = ?1",
            params![turn],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(status, "completed");
    assert_eq!((input, output), (10, 20));
}

#[test]
fn begin_turn_rejects_a_second_running_turn_with_agent_busy() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let first = begin_turn(&db, &session.id, None, None).unwrap();

    let error = begin_turn(&db, &session.id, None, None).unwrap_err();
    assert_eq!(error.to_string(), "AGENT_BUSY");

    end_turn(&db, &first, "aborted", None, None, false).unwrap();
    assert!(begin_turn(&db, &session.id, None, None).is_ok());
}

#[test]
fn move_session_project_reassigns_only_the_project_and_rejects_running_turns() {
    let db = test_db();
    let source = std::env::temp_dir().join(format!("pi-move-source-{}", Uuid::new_v4()));
    let target = std::env::temp_dir().join(format!("pi-move-target-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&source).unwrap();
    std::fs::create_dir_all(&target).unwrap();
    let session = create_session(
        &db,
        Some("Move me".into()),
        Some("agent".into()),
        Some("provider".into()),
        Some("model".into()),
        Some(source.to_string_lossy().to_string()),
    )
    .unwrap();

    // The host stores the same canonical spelling it derives here: resolved,
    // with forward slashes.
    let target_path = crate::db::canonical_project_path(&target.to_string_lossy())
        .expect("canonical project path");
    let moved = move_session_project(&db, &session.id, &target.to_string_lossy()).unwrap();
    let MoveSessionProjectResult::Moved(summary) = moved else {
        panic!("an idle session must move to the requested project");
    };
    assert_eq!(summary.project_path.as_deref(), Some(target_path.as_str()));
    // Title, provider, model, and message count stay with the session.
    assert_eq!(summary.title, "Move me");
    assert_eq!(summary.provider_id.as_deref(), Some("provider"));
    assert_eq!(summary.model_id.as_deref(), Some("model"));
    assert_eq!(summary.message_count, 0);

    // A running turn blocks the move so the live agent cannot switch
    // instruction roots mid-turn.
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    assert!(matches!(
        move_session_project(&db, &session.id, &source.to_string_lossy()).unwrap(),
        MoveSessionProjectResult::Busy
    ));
    end_turn(&db, &turn, "aborted", None, None, false).unwrap();
    assert!(matches!(
        move_session_project(&db, &session.id, &source.to_string_lossy()).unwrap(),
        MoveSessionProjectResult::Moved(_)
    ));

    assert!(matches!(
        move_session_project(&db, "missing-session", &source.to_string_lossy()).unwrap(),
        MoveSessionProjectResult::NotFound
    ));
    assert!(move_session_project(&db, &session.id, "   ").is_err());
}

#[test]
fn aborted_turn_does_not_create_notification() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();

    let ended = end_turn(&db, &turn, "aborted", None, None, true).unwrap();

    assert!(ended.updated);
    assert!(ended.notification.is_none());
    let notification_count: i64 = db
        .conn()
        .query_row("SELECT COUNT(*) FROM notifications", [], |row| row.get(0))
        .unwrap();
    assert_eq!(notification_count, 0);
}

#[test]
fn visible_turn_does_not_create_notification() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();

    let ended = end_turn(&db, &turn, "completed", None, None, false).unwrap();

    assert!(ended.updated);
    assert!(ended.notification.is_none());
    let (status, notification_count): (String, i64) = db
        .conn()
        .query_row(
            "SELECT t.status, COUNT(n.id)
                 FROM turns t
                 LEFT JOIN notifications n ON n.turn_id = t.id
                 WHERE t.id = ?1
                 GROUP BY t.status",
            params![turn],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(status, "completed");
    assert_eq!(notification_count, 0);
}

#[test]
fn search_finds_cjk_and_short_queries() {
    let db = test_db();
    let session = create_session(&db, Some("重构".into()), None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("m1", "帮我重构数据库结构", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let hits = search_messages(&db, "数据库", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, session.id);
    // 2-char query falls back to LIKE.
    let hits = search_messages(&db, "重构", 10).unwrap();
    assert_eq!(hits.len(), 1);
    // Deleting the session clears the index (cascade + FTS trigger).
    delete_session(&db, &session.id).unwrap();
    assert!(search_messages(&db, "数据库", 10).unwrap().is_empty());
}

/// The search snippets must show the window around the match. FTS5's
/// `snippet()` reads the phrase list of the MATCH that positioned its
/// cursor, so a reformulation that reaches a document by rowid alone
/// silently degrades to the head of the document — which still looks like a
/// plausible preview. This pins the observable property.
#[test]
fn search_snippets_center_on_the_match_not_the_document_head() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let filler = "lorem ipsum dolor sit amet ".repeat(60);
    append_message(
        &db,
        &session.id,
        &user_msg(
            "m1",
            &format!("{filler}needle-window-tail"),
            "2025-05-01T00:00:00Z",
        ),
        None,
    )
    .unwrap();
    let hits = search_messages(&db, "needle-window-tail", 10).unwrap();
    assert_eq!(hits.len(), 1);
    assert!(
        hits[0].snippet.contains("needle-window-tail"),
        "snippet is not the window around the match: {:?}",
        hits[0].snippet
    );
    assert!(
        hits[0].snippet.len() < filler.len(),
        "snippet returned the whole body: {} bytes",
        hits[0].snippet.len()
    );
}

/// The ordering indexes are a plan change and must not be a result change.
/// Both branches of `search_messages` are compared with the indexes present
/// and dropped, on the same rows.
#[test]
fn search_results_do_not_depend_on_the_ordering_indexes() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for index in 0..40 {
        append_message(
            &db,
            &session.id,
            &user_msg(
                &format!("m{index:02}"),
                &format!("needle body {index}"),
                &format!("2025-05-01T00:00:{index:02}Z"),
            ),
            None,
        )
        .unwrap();
    }
    let project = |hits: Vec<SearchHit>| {
        hits.into_iter()
            .map(|hit| (hit.message_id, hit.snippet))
            .collect::<Vec<_>>()
    };
    let indexed_fts = project(search_messages(&db, "needle body", 10).unwrap());
    let indexed_like = project(search_messages(&db, "ne", 10).unwrap());
    assert_eq!(indexed_fts.len(), 10);
    assert_eq!(indexed_like.len(), 10);
    // Newest first: the query must rank by created_at, not by row order.
    assert_eq!(indexed_fts[0].0, "m39");

    db.conn()
        .execute_batch(
            "DROP INDEX idx_messages_created;
                 DROP INDEX idx_messages_session_created;",
        )
        .unwrap();
    assert_eq!(
        project(search_messages(&db, "needle body", 10).unwrap()),
        indexed_fts
    );
    assert_eq!(
        project(search_messages(&db, "ne", 10).unwrap()),
        indexed_like
    );
}

/// `boot_maintenance` adds the ordering indexes to an existing database
/// without a schema-version bump, the same way it has always added
/// `idx_turns_ended_at`.
#[test]
fn opening_a_database_creates_the_message_ordering_indexes() {
    let db = test_db();
    for name in ["idx_messages_created", "idx_messages_session_created"] {
        let present: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                params![name],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(present, 1, "{name} was not created");
    }
}

#[test]
fn save_and_activate_message_revision() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let user = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
    let mut a1 = user_msg("a1", "first", "2025-05-01T00:00:01Z");
    a1.role = "assistant".into();
    let mut a2 = user_msg("a2", "second", "2025-05-01T00:00:02Z");
    a2.role = "assistant".into();
    let branch1 = vec![user.clone(), a1.clone()];
    let branch2 = vec![user.clone(), a2.clone()];
    let r1 = save_message_revision(&db, &session.id, "u1", &branch1, true).unwrap();
    assert_eq!(r1.revision_index, 1);
    let r2 = save_message_revision(&db, &session.id, "u1", &branch2, true).unwrap();
    assert_eq!(r2.revision_index, 2);
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed.iter().any(|r| r.revision_index == 1 && !r.is_active));
    assert!(listed.iter().any(|r| r.revision_index == 2 && r.is_active));
    let activated = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
    assert_eq!(activated.len(), 2);
    assert_eq!(activated[1].content, "first");
    assert_eq!(activated[0].revision_root_id.as_deref(), Some("u1"));
    assert_eq!(activated[0].active_revision, Some(1));
    assert_eq!(activated[0].revision_count, Some(2));
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages[1].content, "first");
    assert_eq!(detail.messages[0].active_revision, Some(1));
    assert_eq!(detail.messages[0].revision_count, Some(2));

    // Switching forward restores the second branch and keeps the family key.
    let activated2 = activate_message_revision(&db, &session.id, "u1", 2, &[]).unwrap();
    assert_eq!(activated2[1].content, "second");
    assert_eq!(activated2[0].active_revision, Some(2));
    assert_eq!(activated2[0].revision_root_id.as_deref(), Some("u1"));
}

#[test]
fn save_active_branch_revision_keeps_a_message_appended_after_its_read() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
    // Regenerate archived the discarded original branch as revision 1 and
    // stamped the rewritten prompt as revision 2 of the same family.
    let mut discarded = user_msg("u1", "do it", "2025-04-30T00:00:00Z");
    let mut discarded_answer = user_msg("a1", "the discarded answer", "2025-04-30T00:00:01Z");
    discarded_answer.role = "assistant".into();
    discarded.revision_root_id = Some("u1".into());
    save_message_revision(
        &db,
        &session.id,
        "u1",
        &[discarded, discarded_answer],
        false,
    )
    .unwrap();
    let mut root = user_msg("u2", "redo it", "2025-05-01T00:00:00Z");
    root.revision_root_id = Some("u1".into());
    root.revision_count = Some(2);
    root.active_revision = Some(2);
    append_message(&db, &session.id, &root, Some(&turn)).unwrap();
    let mut tool = user_msg("t1", "ran a command", "2025-05-01T00:00:01Z");
    tool.role = "assistant".into();
    append_message(&db, &session.id, &tool, Some(&turn)).unwrap();

    // The turn's final assistant message lands while the archive is already
    // in flight — the case that used to lose it to a stale rewrite.
    let mut answer = user_msg("a9", "the finished answer", "2025-05-01T00:00:02Z");
    answer.role = "assistant".into();
    append_message(&db, &session.id, &answer, Some(&turn)).unwrap();

    let saved = save_active_branch_revision(&db, &session.id)
        .unwrap()
        .expect("a revision-bearing root is archived");
    assert!(saved.archived);
    assert_eq!(saved.root_user_id, "u1");
    assert_eq!(saved.active_revision, 2);

    // Nothing was dropped, and the pager stamp landed on the root.
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u2", "t1", "a9"],
    );
    assert_eq!(detail.messages[0].revision_count, Some(2));
    assert_eq!(detail.messages[0].active_revision, Some(2));
    assert_eq!(detail.messages[0].revision_root_id.as_deref(), Some("u1"));

    // The branch carries the final answer, so switching back to it later
    // restores a complete turn. It is still live, so what the file holds is
    // a reference to the transcript suffix rather than a second copy of it.
    let payload = transcripts::read_revision(db.data_dir(), &session.id, "u1", 2)
        .unwrap()
        .expect("branch payload");
    assert!(matches!(payload, transcripts::RevisionPayload::Live(_)));
    let branch = &detail.messages[live_branch_start(&detail.messages, "u1").unwrap()..];
    assert_eq!(branch.last().unwrap().id, "a9");

    // A one-line stamp must not reseat the index: seq order and the owning
    // turn stay intact.
    let rows: Vec<(String, i64, Option<String>)> = {
        let conn = db.conn();
        let mut stmt = conn
            .prepare("SELECT id, seq, turn_id FROM messages WHERE session_id = ?1 ORDER BY seq")
            .unwrap();
        let mapped = stmt
            .query_map(params![session.id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .unwrap();
        mapped.map(|row| row.unwrap()).collect()
    };
    assert_eq!(
        rows,
        vec![
            ("u2".to_string(), 0, Some(turn.clone())),
            ("t1".to_string(), 1, Some(turn.clone())),
            ("a9".to_string(), 2, Some(turn.clone())),
        ],
    );
}

#[test]
fn save_active_branch_revision_is_none_without_regenerate_history() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("u1", "hello", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    // The no-revision fast path must be provable without opening or
    // parsing the transcript. If it falls back to get_session, this
    // intentionally hidden temporary fixture makes the old O(history)
    // read fail instead of producing a misleading timing-only test.
    let transcript = db
        .data_dir()
        .join("sessions")
        .join(format!("{}.jsonl", session.id));
    let hidden_transcript = transcript.with_extension("jsonl.hidden");
    std::fs::rename(&transcript, &hidden_transcript).unwrap();
    assert!(save_active_branch_revision(&db, &session.id)
        .unwrap()
        .is_none());
    std::fs::rename(&hidden_transcript, &transcript).unwrap();
    assert!(list_message_revisions(&db, &session.id, "u1")
        .unwrap()
        .is_empty());
}

#[test]
fn save_active_branch_revision_restamps_an_already_archived_branch() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut root = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
    root.revision_count = Some(1);
    root.active_revision = Some(1);
    append_message(&db, &session.id, &root, None).unwrap();
    save_message_revision(&db, &session.id, "u1", &[root.clone()], true).unwrap();

    let saved = save_active_branch_revision(&db, &session.id)
        .unwrap()
        .unwrap();
    assert!(!saved.archived, "revision 1 is already on disk");
    assert_eq!(saved.revision_count, 1);
    assert_eq!(
        list_message_revisions(&db, &session.id, "u1")
            .unwrap()
            .len(),
        1,
    );
}

#[test]
fn save_active_branch_revision_refreshes_an_already_archived_branch() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut root = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
    root.revision_count = Some(1);
    root.active_revision = Some(1);
    append_message(&db, &session.id, &root, None).unwrap();
    save_message_revision(&db, &session.id, "u1", &[root.clone()], true).unwrap();

    // A later prompt on the same branch: the archived copy is now short.
    append_message(
        &db,
        &session.id,
        &user_msg("u2", "and then", "2025-05-01T00:01:00Z"),
        None,
    )
    .unwrap();
    let mut answer = user_msg("a2", "done", "2025-05-01T00:01:01Z");
    answer.role = "assistant".into();
    append_message(&db, &session.id, &answer, None).unwrap();

    let saved = save_active_branch_revision(&db, &session.id)
        .unwrap()
        .unwrap();
    assert!(!saved.archived, "no new index is minted");
    assert_eq!(saved.revision_count, 1);
    // The branch is still live, so the refresh records a reference and the
    // messages stay in the transcript instead of being copied into the
    // revisions file again on every turn.
    let payload = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
        .unwrap()
        .unwrap();
    assert!(matches!(payload, transcripts::RevisionPayload::Live(_)));
    let live = get_session(&db, &session.id).unwrap().unwrap().messages;
    let branch = &live[live_branch_start(&live, "u1").unwrap()..];
    assert_eq!(
        branch.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u1", "u2", "a2"],
    );
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed[0].message_count, 3);
    assert!(listed[0].is_active);
}

/// The reason a live branch is referenced and not copied: a branch that is
/// still in the transcript must cost the revisions file nothing, however
/// many turns run over it. Copying it per turn is what made a real session
/// reach 107 MB for 1152 messages — every turn rewrote a tail that had grown
/// since the turn before, which is O(N²) bytes for content the transcript
/// already held.
#[test]
fn a_live_branch_is_referenced_and_never_copied() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
    let mut root = user_msg("u1", "start", "2025-05-01T00:00:00Z");
    root.revision_count = Some(1);
    root.active_revision = Some(1);
    append_message(&db, &session.id, &root, Some(&turn)).unwrap();
    // A stamped revision root only exists after a regenerate has created a
    // durable revision row. Seed that invariant before exercising the
    // no-copy live-reference path.
    save_message_revision(&db, &session.id, "u1", &[root.clone()], true).unwrap();

    // Ten finished turns, each appending a sizeable answer, each archived
    // exactly the way a real turn ends.
    for index in 0..10 {
        let mut answer = user_msg(
            &format!("a{index}"),
            &"x".repeat(20_000),
            "2025-05-01T00:01:00Z",
        );
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, Some(&turn)).unwrap();
        assert!(
            save_active_branch_revision(&db, &session.id)
                .unwrap()
                .is_some(),
            "the stamped root archives on every turn"
        );
    }

    let path = transcripts::revisions_path(db.data_dir(), &session.id).unwrap();
    let written = std::fs::metadata(&path).unwrap().len();
    assert!(
        written < 8 * 1024,
        "ten turns over a 200 KB branch wrote {written} bytes; \
             a live branch must be referenced, not copied"
    );

    // The branch is still one revision, still counted, and still resolves
    // to every message the transcript holds.
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].message_count, 11);
    assert!(matches!(
        transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .unwrap(),
        transcripts::RevisionPayload::Live(_)
    ));
    let live = get_session(&db, &session.id).unwrap().unwrap().messages;
    let branch = &live[live_branch_start(&live, "u1").unwrap()..];
    assert_eq!(branch.len(), 11);
    assert_eq!(branch.last().unwrap().id, "a9");
    // The reference carries no turn map: a live branch's rows are the
    // session's own index rows, so a restore reads their turns from there.
    // That is what keeps the reference constant-sized instead of one entry
    // per branch message on every turn.
    let payload = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
        .unwrap()
        .unwrap();
    assert!(payload.turns().is_empty());
    let line_bytes = {
        let raw = std::fs::read_to_string(
            transcripts::revisions_path(db.data_dir(), &session.id).unwrap(),
        )
        .unwrap();
        raw.lines().last().unwrap().len()
    };
    assert!(
        line_bytes < 160,
        "the newest reference is {line_bytes} bytes; it must not grow with the branch"
    );

    // And the restore still re-attaches every message to its turn.
    let restored = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
    assert_eq!(restored.len(), 11);
    let with_turn: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM messages
                 WHERE session_id = ?1 AND turn_id = ?2",
            params![session.id, turn],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(with_turn, 11, "all eleven rows keep their owning turn");
}

/// Deleting the turn that owns a regenerate family takes its branch out of
/// the transcript, so the reference written while that branch was live has
/// to become a stored payload in the same breath. Otherwise the file names
/// a suffix that no longer exists and paging back to the variant fails.
#[test]
fn dropping_a_branch_root_stores_its_live_reference_first() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
    let mut root = user_msg("u1", "start", "2025-05-01T00:00:00Z");
    root.revision_count = Some(1);
    root.active_revision = Some(1);
    append_message(&db, &session.id, &root, Some(&turn)).unwrap();
    let mut answer = user_msg("a1", "the answer", "2025-05-01T00:01:00Z");
    answer.role = "assistant".into();
    append_message(&db, &session.id, &answer, Some(&turn)).unwrap();
    save_message_revision(
        &db,
        &session.id,
        "u1",
        &[root.clone(), answer.clone()],
        true,
    )
    .unwrap();
    save_active_branch_revision(&db, &session.id)
        .unwrap()
        .unwrap();
    assert!(matches!(
        transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .unwrap(),
        transcripts::RevisionPayload::Live(_)
    ));

    // The user deletes the turn. No revision call of its own runs for it.
    let mut other = user_msg("u2", "another question", "2025-05-01T00:02:00Z");
    other.role = "assistant".into();
    replace_messages(&db, &session.id, &[other]).unwrap();

    let stored = match transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
        .unwrap()
        .expect("the dropped branch was stored before the rewrite")
    {
        transcripts::RevisionPayload::Stored(record) => record,
        transcripts::RevisionPayload::Live(_) => {
            panic!("a branch that left the transcript must be stored")
        }
    };
    assert_eq!(
        stored
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );
}

/// Two user turns each own a regenerate family and both are referenced, then
/// an edit cuts the earlier one away. The later family's root leaves the
/// transcript in that same rewrite, so its reference has to be stored in
/// full — it is not the branch the truncate archives itself.
#[test]
fn truncate_from_stores_a_later_familys_reference_first() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
    let mut first = user_msg("u1", "one", "2025-05-01T00:00:00Z");
    first.revision_count = Some(1);
    first.active_revision = Some(1);
    append_message(&db, &session.id, &first, Some(&turn)).unwrap();
    let mut first_answer = user_msg("a1", "first answer", "2025-05-01T00:00:01Z");
    first_answer.role = "assistant".into();
    append_message(&db, &session.id, &first_answer, Some(&turn)).unwrap();
    save_message_revision(
        &db,
        &session.id,
        "u1",
        &[first.clone(), first_answer.clone()],
        true,
    )
    .unwrap();
    save_active_branch_revision(&db, &session.id)
        .unwrap()
        .unwrap();

    let mut second = user_msg("u2", "two", "2025-05-01T00:01:00Z");
    second.revision_count = Some(1);
    second.active_revision = Some(1);
    append_message(&db, &session.id, &second, Some(&turn)).unwrap();
    let mut second_answer = user_msg("a2", "second answer", "2025-05-01T00:01:01Z");
    second_answer.role = "assistant".into();
    append_message(&db, &session.id, &second_answer, Some(&turn)).unwrap();
    save_message_revision(
        &db,
        &session.id,
        "u2",
        &[second.clone(), second_answer.clone()],
        true,
    )
    .unwrap();
    save_active_branch_revision(&db, &session.id)
        .unwrap()
        .unwrap();

    let second_index = list_message_revisions(&db, &session.id, "u2").unwrap()[0].revision_index;
    assert!(matches!(
        transcripts::read_revision(db.data_dir(), &session.id, "u2", second_index)
            .unwrap()
            .unwrap(),
        transcripts::RevisionPayload::Live(_)
    ));

    // Editing the FIRST turn cuts the whole second turn away from the
    // transcript, and only the first family is the regenerate root.
    truncate_from(&db, &session.id, Some("u1"), None).unwrap();

    let stored = match transcripts::read_revision(db.data_dir(), &session.id, "u2", second_index)
        .unwrap()
        .expect("the later family was stored before its root left the transcript")
    {
        transcripts::RevisionPayload::Stored(record) => record,
        transcripts::RevisionPayload::Live(_) => {
            panic!("a branch that left the transcript must be stored")
        }
    };
    assert_eq!(
        stored
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u2", "a2"]
    );
}

/// The other half of the same hazard: a revision switch restores a prefix
/// from before a later family, and that later family leaves the transcript
/// without the switch ever naming it.
#[test]
fn activate_message_revision_stores_a_later_familys_reference_first() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
    // Family u1 has two variants: the first does not contain u2 at all.
    let mut first = user_msg("u1", "one", "2025-05-01T00:00:00Z");
    first.revision_count = Some(2);
    first.active_revision = Some(2);
    append_message(&db, &session.id, &first, Some(&turn)).unwrap();
    let mut first_answer = user_msg("a1", "v1 answer", "2025-05-01T00:00:01Z");
    first_answer.role = "assistant".into();
    save_message_revision(
        &db,
        &session.id,
        "u1",
        &[first.clone(), first_answer.clone()],
        false,
    )
    .unwrap();
    append_message(&db, &session.id, &first_answer, Some(&turn)).unwrap();

    let mut second = user_msg("u2", "two", "2025-05-01T00:01:00Z");
    second.revision_count = Some(1);
    second.active_revision = Some(1);
    append_message(&db, &session.id, &second, Some(&turn)).unwrap();
    let mut second_answer = user_msg("a2", "second answer", "2025-05-01T00:01:01Z");
    second_answer.role = "assistant".into();
    append_message(&db, &session.id, &second_answer, Some(&turn)).unwrap();
    save_active_branch_revision(&db, &session.id)
        .unwrap()
        .unwrap();

    let second_index = list_message_revisions(&db, &session.id, "u2").unwrap()[0].revision_index;
    assert!(matches!(
        transcripts::read_revision(db.data_dir(), &session.id, "u2", second_index)
            .unwrap()
            .unwrap(),
        transcripts::RevisionPayload::Live(_)
    ));

    // Variant 1 of u1 predates u2, so restoring it drops u2 entirely.
    let restored = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
    assert_eq!(
        restored.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );

    let stored = match transcripts::read_revision(db.data_dir(), &session.id, "u2", second_index)
        .unwrap()
        .expect("the later family was stored before the switch dropped it")
    {
        transcripts::RevisionPayload::Stored(record) => record,
        transcripts::RevisionPayload::Live(_) => {
            panic!("a branch that left the transcript must be stored")
        }
    };
    assert_eq!(
        stored
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u2", "a2"]
    );
}

/// The incident shape: a branch archived on agent_end kept growing (later
/// prompts, an error-ended turn that never re-archived it). Paging away and
/// back must restore all of it, not the copy taken at the first archive.
#[test]
fn activate_message_revision_archives_the_grown_live_branch_first() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
    let prefix_msg = user_msg("u0", "earlier", "2025-04-29T00:00:00Z");
    append_message(&db, &session.id, &prefix_msg, Some(&turn)).unwrap();
    // Regenerate archived the original tail as revision 1 ...
    let mut discarded = user_msg("u1", "do it", "2025-04-30T00:00:00Z");
    discarded.revision_root_id = Some("u1".into());
    let mut discarded_answer = user_msg("a1", "old answer", "2025-04-30T00:00:01Z");
    discarded_answer.role = "assistant".into();
    save_message_revision(
        &db,
        &session.id,
        "u1",
        &[discarded, discarded_answer],
        false,
    )
    .unwrap();
    // ... and the rewritten prompt finished and was archived as revision 2.
    let mut root = user_msg("u2", "redo it", "2025-05-01T00:00:00Z");
    root.revision_root_id = Some("u1".into());
    root.revision_count = Some(2);
    root.active_revision = Some(2);
    append_message(&db, &session.id, &root, Some(&turn)).unwrap();
    let mut answer = user_msg("a2", "new answer", "2025-05-01T00:00:01Z");
    answer.role = "assistant".into();
    append_message(&db, &session.id, &answer, Some(&turn)).unwrap();
    save_message_revision(&db, &session.id, "u1", &[root, answer], true).unwrap();
    // The conversation went on; this turn ended in an error, so nothing
    // re-archived the branch.
    append_message(
        &db,
        &session.id,
        &user_msg("u3", "continue", "2025-05-01T00:05:00Z"),
        Some(&turn),
    )
    .unwrap();
    let mut failed = user_msg("a3", "", "2025-05-01T00:05:01Z");
    failed.role = "assistant".into();
    failed.status = Some("error".into());
    append_message(&db, &session.id, &failed, Some(&turn)).unwrap();

    // Page back to the original, with a deliberately wrong renderer prefix:
    // the durable transcript decides what stays in front of the branch.
    let back = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
    assert_eq!(
        back.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u0", "u1", "a1"],
    );
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed.len(), 2, "no extra variant was minted");
    assert_eq!(
        listed[1].message_count, 4,
        "revision 2 now holds the grown branch"
    );

    // Page forward again: the whole grown branch is back, including the
    // failed turn, and the prefix kept its owning turn.
    let forward = activate_message_revision(&db, &session.id, "u1", 2, &[]).unwrap();
    assert_eq!(
        forward.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u0", "u2", "a2", "u3", "a3"],
    );
    assert_eq!(forward[1].active_revision, Some(2));
    assert_eq!(forward[1].revision_count, Some(2));
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages.len(), 5);
    let prefix_turn: Option<String> = db
        .conn()
        .query_row(
            "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = 'u0'",
            params![session.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(prefix_turn.as_deref(), Some(turn.as_str()));
    let restored_with_turn: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM messages
                 WHERE session_id = ?1 AND turn_id = ?2 AND id IN ('u2', 'a2', 'u3', 'a3')",
            params![session.id, turn],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        restored_with_turn, 4,
        "rows that left the index with the branch get their turn back"
    );
}

/// A regenerate stamped the new prompt as variant 2, then its turn failed
/// before agent_end archived it. Paging away must store that tail as its
/// own variant instead of writing it over variant 1.
#[test]
fn activate_message_revision_keeps_a_stamped_unarchived_branch_as_its_own_variant() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut discarded = user_msg("u1", "do it", "2025-04-30T00:00:00Z");
    discarded.revision_root_id = Some("u1".into());
    let mut discarded_answer = user_msg("a1", "old answer", "2025-04-30T00:00:01Z");
    discarded_answer.role = "assistant".into();
    save_message_revision(
        &db,
        &session.id,
        "u1",
        &[discarded, discarded_answer],
        false,
    )
    .unwrap();
    let mut root = user_msg("u2", "redo it", "2025-05-01T00:00:00Z");
    root.revision_root_id = Some("u1".into());
    root.revision_count = Some(2);
    root.active_revision = Some(2);
    append_message(&db, &session.id, &root, None).unwrap();
    let mut failed = user_msg("a2", "", "2025-05-01T00:00:01Z");
    failed.role = "assistant".into();
    failed.status = Some("error".into());
    append_message(&db, &session.id, &failed, None).unwrap();

    let back = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
    assert_eq!(
        back.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u1", "a1"],
    );
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed.len(), 2);
    let original = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
        .unwrap()
        .unwrap();
    let stored = match original {
        transcripts::RevisionPayload::Stored(record) => record,
        transcripts::RevisionPayload::Live(_) => {
            panic!("variant 1 was archived before the switch and stays stored")
        }
    };
    assert_eq!(
        stored.messages.last().unwrap().id,
        "a1",
        "variant 1 is intact"
    );
    let forward = activate_message_revision(&db, &session.id, "u1", 2, &[]).unwrap();
    assert_eq!(
        forward.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["u2", "a2"],
    );
}

#[test]
fn refresh_message_revision_rejects_an_unknown_index() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let root = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
    assert!(refresh_message_revision(&db, &session.id, "u1", 1, &[root]).is_err());
}

#[test]
fn replace_messages_preserves_owning_turn_ids() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
    let kept = user_msg("a", "one", "2025-05-01T00:00:00Z");
    append_message(&db, &session.id, &kept, Some(&turn)).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("b", "two", "2025-05-01T00:00:01Z"),
        Some(&turn),
    )
    .unwrap();

    replace_messages(&db, &session.id, &[kept]).unwrap();
    let owning: Option<String> = db
        .conn()
        .query_row(
            "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = 'a'",
            params![session.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owning.as_deref(), Some(turn.as_str()));
}

#[test]
fn truncate_from_drops_the_tail_and_archives_the_discarded_branch() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("u0", "earlier", "2025-05-01T00:00:00Z"),
        Some(&turn),
    )
    .unwrap();
    let mut root = user_msg("u1", "do it", "2025-05-01T00:00:01Z");
    root.revision_root_id = Some("u1".into());
    root.revision_count = Some(1);
    root.active_revision = Some(1);
    append_message(&db, &session.id, &root, Some(&turn)).unwrap();
    let mut answer = user_msg("a1", "old answer", "2025-05-01T00:00:02Z");
    answer.role = "assistant".into();
    append_message(&db, &session.id, &answer, Some(&turn)).unwrap();

    let result = truncate_from(&db, &session.id, Some("u1"), None).unwrap();
    assert_eq!(result.kept_count, 1);
    assert_eq!(result.discarded_count, 2);
    assert_eq!(result.aborted_turn_id.as_deref(), Some(turn.as_str()));
    let revision = result.revision.unwrap();
    assert_eq!(revision.root_user_id, "u1");
    assert_eq!(revision.revision_count, 2);
    assert_eq!(revision.active_revision, 2);

    let detail = get_session(&db, &session.id).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u0"]
    );
    let status: String = db
        .conn()
        .query_row(
            "SELECT status FROM turns WHERE id = ?1",
            params![turn],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(status, "aborted");
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].message_count, 2);
    assert!(!listed[0].is_active);
    let owning: Option<String> = db
        .conn()
        .query_row(
            "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = 'u0'",
            params![session.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owning.as_deref(), Some(turn.as_str()));
}

#[test]
fn truncate_from_rejects_an_unknown_message() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("u1", "hello", "2025-05-01T00:00:00Z"),
        None,
    )
    .unwrap();
    let error = truncate_from(&db, &session.id, Some("gone"), None).unwrap_err();
    assert!(error.to_string().contains("NOT_FOUND"));
    assert_eq!(
        get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        1
    );
}

#[test]
fn truncate_from_refreshes_the_stamped_revision() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut original = user_msg("u1", "do it", "2025-05-01T00:00:00Z");
    original.revision_root_id = Some("u1".into());
    original.active_revision = Some(1);
    let mut original_answer = user_msg("a0", "stale", "2025-05-01T00:00:01Z");
    original_answer.role = "assistant".into();
    save_message_revision(
        &db,
        &session.id,
        "u1",
        &[original.clone(), original_answer],
        true,
    )
    .unwrap();
    append_message(&db, &session.id, &original, None).unwrap();
    let mut grown = user_msg("a1", "grown answer", "2025-05-01T00:00:02Z");
    grown.role = "assistant".into();
    append_message(&db, &session.id, &grown, None).unwrap();

    truncate_from(&db, &session.id, Some("u1"), None).unwrap();
    let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].message_count, 2);
    let payload = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
        .unwrap()
        .unwrap();
    let stored = match payload {
        transcripts::RevisionPayload::Stored(record) => record,
        transcripts::RevisionPayload::Live(_) => {
            panic!("a branch that left the transcript must be stored in full")
        }
    };
    assert_eq!(
        stored
            .messages
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>(),
        vec!["u1", "a1"]
    );
}

fn streaming_assistant(id: &str, content: &str) -> UiMessage {
    let mut message = user_msg(id, content, "2025-05-01T00:00:01Z");
    message.role = "assistant".into();
    message.status = Some("streaming".into());
    message.thinking = Some("still thinking".into());
    message
}

fn streaming_flag(db: &Database, id: &str) -> Option<i64> {
    db.conn()
        .query_row(
            "SELECT streaming FROM messages WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .unwrap()
}

fn messages_have_streaming_column(db: &Database) -> bool {
    db.conn()
        .query_row(
            "SELECT EXISTS(
                   SELECT 1 FROM pragma_table_info('messages') WHERE name = 'streaming'
                 )",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

/// Randomized differential check of the one fact this change caches. A
/// session is driven through provisional appends, settled snapshots, retried
/// duplicates of the same id and checkpoint recovery, and after every step the
/// index's `streaming` bit and the guard's answer have to agree with the
/// transcript itself.
#[test]
fn the_streaming_bit_matches_the_transcript_under_random_appends() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut seed = 0x2545_F491_4F6C_DD1Du64;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for step in 0..80 {
        let id = format!("m{}", next() % 6);
        let mut message = user_msg(&id, &format!("body {step}"), "2025-05-01T00:00:00Z");
        message.role = if next() % 4 == 0 {
            "user".into()
        } else {
            "assistant".into()
        };
        if message.role == "assistant" {
            message.status = Some(
                if next() % 2 == 0 {
                    "streaming"
                } else {
                    "complete"
                }
                .into(),
            );
        }
        let appended = append_message(&db, &session.id, &message, None);
        assert!(
            !format!("{appended:?}").contains("missing from its transcript"),
            "step {step}: the settled row could not reach the transcript: {appended:?}"
        );
        if next() % 3 == 0 {
            let _ = save_inflight_message(&db, &session.id, None, &message);
        }
        if next() % 7 == 0 {
            let _ = recover_inflight_message(&db, &session.id, next() % 2 == 0);
        }
        let records =
            dedupe_records(transcripts::read_transcript(db.data_dir(), &session.id).unwrap());
        for record in &records {
            assert_eq!(
                streaming_flag(&db, &record.id),
                Some(i64::from(record_is_streaming(record))),
                "step {step}: the index disagrees with the transcript for {}",
                record.id
            );
            assert_eq!(
                streaming_assistant_indexed(&db, &session.id, &record.id).unwrap(),
                record_is_streaming(record),
                "step {step}: the guard disagrees with the transcript for {}",
                record.id
            );
        }
    }
}

/// The guard reads the index, not the transcript: a live streaming row keeps
/// its checkpoint even when the transcript file is gone.
#[test]
fn the_streaming_guard_answers_from_the_index_not_from_the_transcript() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &streaming_assistant("a1", "partial"),
        None,
    )
    .unwrap();
    let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    assert!(transcript.exists());
    std::fs::remove_file(&transcript).unwrap();

    assert!(save_inflight_message(
        &db,
        &session.id,
        None,
        &streaming_assistant("a1", "partial")
    )
    .unwrap());
    assert!(transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());
}

/// The mirror image: a row the index cannot answer for is resolved from the
/// transcript, which is what makes an unrebuilt database behave exactly as it
/// did before the cache existed. Clearing the column *and* deleting the file
/// makes the two sources disagree, so the answer says which one was read.
#[test]
fn a_message_written_before_the_streaming_column_answers_from_the_transcript() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &streaming_assistant("a1", "partial"),
        None,
    )
    .unwrap();
    db.conn()
        .execute("UPDATE messages SET streaming = NULL WHERE id = 'a1'", [])
        .unwrap();

    // The transcript has the streaming row, and the fallback finds it.
    assert!(save_inflight_message(
        &db,
        &session.id,
        None,
        &streaming_assistant("a1", "partial")
    )
    .unwrap());

    // Now only the column could answer "streaming"; the file cannot. The
    // checkpoint is dropped, so the file is the source that answered.
    let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    std::fs::remove_file(&transcript).unwrap();
    assert!(!save_inflight_message(
        &db,
        &session.id,
        None,
        &streaming_assistant("a1", "partial")
    )
    .unwrap());
    assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());
}

/// The column is a cache of the transcript's last copy, so landing a terminal
/// snapshot has to re-stamp it. A stale row would keep answering "still
/// streaming", refuse the terminal row and lose the reply.
#[test]
fn the_streaming_column_tracks_the_last_copy_of_a_message() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let settled = |id: &str, text: &str| {
        let mut message = streaming_assistant(id, text);
        message.status = Some("complete".into());
        message
    };

    append_message(
        &db,
        &session.id,
        &streaming_assistant("a1", "partial"),
        None,
    )
    .unwrap();
    assert_eq!(streaming_flag(&db, "a1"), Some(1));
    append_message(
        &db,
        &session.id,
        &settled("a1", "partial and complete"),
        None,
    )
    .unwrap();
    assert_eq!(streaming_flag(&db, "a1"), Some(0));
    append_message(&db, &session.id, &streaming_assistant("a2", "second"), None).unwrap();
    assert_eq!(streaming_flag(&db, "a2"), Some(1));

    // Every row agrees with the transcript's own last copy of its id.
    let records = dedupe_records(transcripts::read_transcript(db.data_dir(), &session.id).unwrap());
    assert_eq!(records.len(), 2);
    for record in records {
        assert_eq!(
            streaming_flag(&db, &record.id),
            Some(i64::from(record_is_streaming(&record))),
            "the index disagrees with the transcript for {}",
            record.id
        );
    }
}

/// The column arrives through boot maintenance, not a versioned migration: no
/// row is rewritten and no backup is taken, so a database that predates it
/// keeps working and simply answers from the transcript until its rows are
/// rewritten by an append.
#[test]
fn opening_a_database_adds_the_streaming_column() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &streaming_assistant("a1", "partial"),
        None,
    )
    .unwrap();
    assert!(messages_have_streaming_column(&db));
    db.conn()
        .execute_batch("ALTER TABLE messages DROP COLUMN streaming")
        .unwrap();
    drop(db);

    let db = Database::open(&path).unwrap();
    assert!(messages_have_streaming_column(&db));
    assert_eq!(streaming_flag(&db, "a1"), None);
    assert!(save_inflight_message(
        &db,
        &session.id,
        None,
        &streaming_assistant("a1", "partial")
    )
    .unwrap());
}
/// A device that lost a settled row's bytes leaves the index claiming the
/// reply is finished while the transcript still ends on the provisional row.
/// The checkpoint is then the durable copy, so recovery has to promote it —
/// and re-stamp the index — instead of dropping it as a settled duplicate.
#[test]
fn a_settled_index_row_over_a_provisional_transcript_row_still_recovers() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &streaming_assistant("a1", "partial"),
        None,
    )
    .unwrap();
    assert!(save_inflight_message(
        &db,
        &session.id,
        None,
        &streaming_assistant("a1", "partial reply")
    )
    .unwrap());
    // The crash window: the index was re-stamped, the row's bytes never were.
    db.conn()
        .execute("UPDATE messages SET streaming = 0 WHERE id = 'a1'", [])
        .unwrap();

    let recovered = recover_inflight_messages(&db, false).unwrap();
    assert_eq!(recovered.len(), 1, "the reply was dropped as a duplicate");
    assert_eq!(recovered[0].1.content, "partial reply");
    assert_eq!(streaming_flag(&db, "a1"), Some(0));
    let records = dedupe_records(transcripts::read_transcript(db.data_dir(), &session.id).unwrap());
    assert_eq!(records.len(), 1);
    assert_eq!(
        record_index_text(&records[0]).as_deref(),
        Some("partial reply")
    );
}

/// The mirror window: the transcript lost the provisional row while the index
/// kept it. The checkpoint is again the only copy, and the promotion has to
/// append the row back instead of failing because the file does not have it.
#[test]
fn a_reply_whose_transcript_row_was_lost_is_appended_back_on_recovery() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &streaming_assistant("a1", "partial"),
        None,
    )
    .unwrap();
    assert!(save_inflight_message(
        &db,
        &session.id,
        None,
        &streaming_assistant("a1", "partial reply")
    )
    .unwrap());
    // The transcript lost the row's bytes; only the index still has it.
    let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
    std::fs::write(&transcript, "").unwrap();

    let recovered = recover_inflight_messages(&db, false).unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(streaming_flag(&db, "a1"), Some(0));
    let records = dedupe_records(transcripts::read_transcript(db.data_dir(), &session.id).unwrap());
    assert_eq!(records.len(), 1, "the promoted row never reached the file");
    assert_eq!(
        record_index_text(&records[0]).as_deref(),
        Some("partial reply")
    );
}

#[test]
fn inflight_checkpoint_is_promoted_as_aborted_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    append_message(
        &db,
        &session.id,
        &user_msg("u1", "hello", "2025-05-01T00:00:00Z"),
        Some(&turn),
    )
    .unwrap();

    // Two checkpoints of the same reply: the file is replaced, not appended.
    assert!(save_inflight_message(
        &db,
        &session.id,
        Some(&turn),
        &streaming_assistant("a1", "par")
    )
    .unwrap());
    assert!(save_inflight_message(
        &db,
        &session.id,
        Some(&turn),
        &streaming_assistant("a1", "partial")
    )
    .unwrap());
    assert!(transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());
    assert_eq!(
        get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        1
    );
    drop(db);

    // A new process: the boot sweep aborts the turn, then the checkpoint
    // becomes the aborted tail of the transcript.
    let db = Database::open(&path).unwrap();
    let recovered = recover_inflight_messages(&db, false).unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].0, session.id);
    assert_eq!(recovered[0].1.content, "partial");
    assert_eq!(recovered[0].1.status.as_deref(), Some("aborted"));
    assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());

    let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[1].id, "a1");
    assert_eq!(messages[1].thinking.as_deref(), Some("still thinking"));
    assert_eq!(messages[1].status.as_deref(), Some("aborted"));
    let owning: Option<String> = db
        .conn()
        .query_row("SELECT turn_id FROM messages WHERE id = 'a1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(owning.as_deref(), Some(turn.as_str()));
    // Running it again finds nothing to do.
    assert!(recover_inflight_messages(&db, false).unwrap().is_empty());
}

#[test]
fn final_row_supersedes_checkpoint_and_late_checkpoint_cannot_resurrect_it() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    assert!(save_inflight_message(
        &db,
        &session.id,
        Some(&turn),
        &streaming_assistant("a1", "partial")
    )
    .unwrap());

    let mut final_row = streaming_assistant("a1", "partial and complete");
    final_row.status = Some("complete".into());
    append_message(&db, &session.id, &final_row, Some(&turn)).unwrap();
    assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());

    // A checkpoint call that was already in flight when the final row landed.
    assert!(!save_inflight_message(
        &db,
        &session.id,
        Some(&turn),
        &streaming_assistant("a1", "partial")
    )
    .unwrap());
    assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());
    assert!(recover_inflight_message(&db, &session.id, true)
        .unwrap()
        .is_none());

    let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].content, "partial and complete");
    assert_eq!(messages[0].status.as_deref(), Some("complete"));
}

#[test]
fn checkpoint_for_a_newer_fragment_survives_an_older_final_row() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    assert!(save_inflight_message(
        &db,
        &session.id,
        Some(&turn),
        &streaming_assistant("a2", "second")
    )
    .unwrap());

    let mut earlier = streaming_assistant("a1", "first");
    earlier.status = Some("complete".into());
    append_message(&db, &session.id, &earlier, Some(&turn)).unwrap();
    assert!(transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());
}

#[test]
fn empty_streaming_message_is_not_checkpointed() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let mut empty = streaming_assistant("a1", "   ");
    empty.thinking = None;
    assert!(!save_inflight_message(&db, &session.id, None, &empty).unwrap());
    assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());
    assert!(save_inflight_message(
        &db,
        &session.id,
        None,
        &user_msg("u1", "x", "2025-05-01T00:00:00Z")
    )
    .is_err());
}

#[test]
fn completed_turn_end_keeps_an_unindexed_checkpoint() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    assert!(save_inflight_message(
        &db,
        &session.id,
        Some(&turn),
        &streaming_assistant("a1", "partial")
    )
    .unwrap());

    let ended = end_turn_settling(&db, &turn, "completed", None, None, false, false).unwrap();
    assert!(ended.updated);
    assert!(ended.recovered.is_none());
    assert!(
        transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists(),
        "outbox may still be draining; do not drop the only copy (D327)"
    );
    assert!(get_session(&db, &session.id)
        .unwrap()
        .unwrap()
        .messages
        .is_empty());

    assert!(
        recover_inflight_messages(&db, false).unwrap().is_empty(),
        "boot leaves a completed leftover for the outbox"
    );
    assert!(transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());

    let recovered = recover_inflight_messages(&db, true).unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].1.content, "partial");
    assert_eq!(recovered[0].1.status.as_deref(), Some("complete"));
    let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].id, "a1");
    assert_eq!(messages[0].status.as_deref(), Some("complete"));
}

#[test]
fn completed_turn_end_drops_checkpoint_once_the_final_row_landed() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    assert!(save_inflight_message(
        &db,
        &session.id,
        Some(&turn),
        &streaming_assistant("a1", "partial")
    )
    .unwrap());
    let mut final_row = streaming_assistant("a1", "partial and complete");
    final_row.status = Some("complete".into());
    append_message(&db, &session.id, &final_row, Some(&turn)).unwrap();

    let ended = end_turn_settling(&db, &turn, "completed", None, None, false, false).unwrap();
    assert!(ended.updated);
    assert!(ended.recovered.is_none());
    assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());
    let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].content, "partial and complete");
    assert_eq!(messages[0].status.as_deref(), Some("complete"));
}

#[test]
fn sidecar_loss_recovers_the_checkpoint_at_turn_end() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    assert!(save_inflight_message(
        &db,
        &session.id,
        Some(&turn),
        &streaming_assistant("a1", "partial")
    )
    .unwrap());

    let ended = end_turn_settling(
        &db,
        &turn,
        "aborted",
        Some("TURN_ABORTED"),
        None,
        false,
        true,
    )
    .unwrap();
    assert!(ended.updated);
    let recovered = ended.recovered.expect("checkpoint promoted");
    assert_eq!(recovered.id, "a1");
    assert_eq!(recovered.status.as_deref(), Some("aborted"));
    assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());
    let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].content, "partial");

    // The final row for the same id, should it still arrive, is a no-op.
    let mut late = streaming_assistant("a1", "partial");
    late.status = Some("aborted".into());
    append_message(&db, &session.id, &late, Some(&turn)).unwrap();
    assert_eq!(
        get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        1
    );
}

#[test]
fn user_stop_keeps_the_checkpoint_until_the_final_row_lands() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    assert!(save_inflight_message(
        &db,
        &session.id,
        Some(&turn),
        &streaming_assistant("a1", "partial")
    )
    .unwrap());

    let ended = end_turn_settling(
        &db,
        &turn,
        "aborted",
        Some("TURN_ABORTED"),
        None,
        false,
        false,
    )
    .unwrap();
    assert!(ended.updated);
    assert!(ended.recovered.is_none());
    assert!(transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());

    let mut final_row = streaming_assistant("a1", "partial");
    final_row.status = Some("aborted".into());
    append_message(&db, &session.id, &final_row, Some(&turn)).unwrap();
    assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
        .unwrap()
        .exists());
    assert_eq!(
        get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        1
    );
}

#[test]
fn delete_session_removes_the_checkpoint_file() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    assert!(save_inflight_message(
        &db,
        &session.id,
        None,
        &streaming_assistant("a1", "partial")
    )
    .unwrap());
    let path = transcripts::inflight_path(db.data_dir(), &session.id).unwrap();
    assert!(path.exists());
    assert!(delete_session(&db, &session.id).unwrap());
    assert!(!path.exists());
    assert!(recover_inflight_messages(&db, true).unwrap().is_empty());
}

#[test]
fn token_usage_history_aggregation() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();

    let usage = json!({
        "inputTokens": 120,
        "outputTokens": 80,
        "cacheReadTokens": 40,
        "cacheWriteTokens": 10,
        "reasoningTokens": 20
    });

    let ended =
        end_turn_settling(&db, &turn, "completed", None, Some(&usage), false, false).unwrap();
    assert!(ended.updated);
    let ended_at: i64 = db
        .conn()
        .query_row(
            "SELECT ended_at FROM turns WHERE id = ?1",
            params![turn],
            |r| r.get(0),
        )
        .unwrap();

    let history =
        get_token_usage_history(&db, Some(ended_at - 1_000), Some(ended_at + 1_000), "day")
            .unwrap();
    let totals = history.get("totals").unwrap();
    assert_eq!(totals.get("inputTokens").unwrap().as_i64(), Some(120));
    assert_eq!(totals.get("outputTokens").unwrap().as_i64(), Some(80));
    assert_eq!(totals.get("totalTokens").unwrap().as_i64(), Some(250));
    assert_eq!(totals.get("cacheReadTokens").unwrap().as_i64(), Some(40));
    assert_eq!(totals.get("turnCount").unwrap().as_i64(), Some(1));

    let items = history.get("items").unwrap().as_array().unwrap();
    assert!(!items.is_empty());
    let active = items
        .iter()
        .find(|item| item.get("turnCount").and_then(|v| v.as_i64()) == Some(1))
        .expect("active day");
    assert_eq!(active.get("totalTokens").unwrap().as_i64(), Some(250));
}

#[test]
fn token_usage_history_uses_iso_week_year() {
    let db = test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let turn = begin_turn(&db, &session.id, None, None).unwrap();
    let usage = json!({ "inputTokens": 1, "outputTokens": 1 });
    end_turn_settling(&db, &turn, "completed", None, Some(&usage), false, false).unwrap();
    // Monday 2025-12-29 is ISO week 1 of 2026.
    let ended_at = chrono::TimeZone::with_ymd_and_hms(&chrono::Utc, 2025, 12, 29, 12, 0, 0)
        .unwrap()
        .timestamp_millis();
    db.conn()
        .execute(
            "UPDATE turns SET ended_at = ?1 WHERE id = ?2",
            params![ended_at, turn],
        )
        .unwrap();

    let history = get_token_usage_history(
        &db,
        Some(ended_at - 86_400_000),
        Some(ended_at + 86_400_000),
        "week",
    )
    .unwrap();
    let items = history.get("items").unwrap().as_array().unwrap();
    let active = items
        .iter()
        .find(|item| item.get("turnCount").and_then(|v| v.as_i64()) == Some(1))
        .expect("iso week");
    assert_eq!(
        active.get("date").and_then(|v| v.as_str()),
        Some("2026-W01")
    );
}

#[test]
fn token_usage_history_defaults_to_a_bounded_window() {
    let db = test_db();
    let history = get_token_usage_history(&db, None, None, "day").unwrap();
    let items = history.get("items").unwrap().as_array().unwrap();
    assert!(items.len() >= 365);
    assert!(items.len() <= 53 * 7 + 1);
    assert_eq!(
        history
            .get("totals")
            .unwrap()
            .get("turnCount")
            .unwrap()
            .as_i64(),
        Some(0)
    );
}
