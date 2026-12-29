use super::*;

fn plain_read(content: &str) -> String {
    hashline::strip_write_markup(content)
}

#[tokio::test]
async fn computer_local_tool_passes_host_execution_gate_after_authorization() {
    // The trusted desktop runner calls tools.execute for normal permission
    // evaluation before it runs the local Computer handler. Host-core must
    // acknowledge this gate instead of treating Computer as an unknown tool.
    let result = execute_tool(
        None,
        None,
        "Computer",
        &serde_json::json!({ "instruction": "inspect the current window" }),
        5_000,
    )
    .await;

    assert!(result.ok, "Computer host gate failed: {:?}", result.content);
    assert_eq!(result.content["authorized"], true);
}

#[test]
fn desktop_dispatch_outlasts_every_electron_budget_it_wraps() {
    // Copies of the Electron budgets, bound to their sources by
    // `apps/desktop/test/plugin-timeout-budgets.test.mjs`, which reads both
    // sides: the plugin tool budget (`PLUGIN_TOOL_TIMEOUT_MS`, 110s) and the
    // widest MCP leg (`MCP_CONNECT_TIMEOUT_MS` + `MCP_TOOL_DISCOVERY_TIMEOUT_MS`
    // + `MCP_CALL_TIMEOUT_MS`). host-core must not give up first, or a tool
    // that is still inside its own budget (e.g. an `agent.complete` call, or
    // an MCP call that first pays a lazy handshake and a catalog traversal)
    // gets TOOL_TIMEOUT.
    const PLUGIN_TOOL_TIMEOUT_MS: u64 = 110_000;
    const MCP_CONNECT_TIMEOUT_MS: u64 = 10_000;
    const MCP_TOOL_DISCOVERY_TIMEOUT_MS: u64 = 30_000;
    const MCP_CALL_TIMEOUT_MS: u64 = 100_000;

    assert_eq!(
        desktop_dispatch_timeout_ms(None),
        DESKTOP_TOOL_DISPATCH_TIMEOUT_MS
    );
    assert!(desktop_dispatch_timeout_ms(None) > PLUGIN_TOOL_TIMEOUT_MS);
    assert!(
        desktop_dispatch_timeout_ms(None)
            > MCP_CONNECT_TIMEOUT_MS + MCP_TOOL_DISCOVERY_TIMEOUT_MS + MCP_CALL_TIMEOUT_MS
    );
    assert_eq!(desktop_dispatch_timeout_ms(Some(5_000)), 5_000);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn glob_traversal_does_not_occupy_the_async_worker() {
    let dir = tempfile::tempdir().unwrap();
    for directory in 0..60 {
        let path = dir.path().join(format!("dir-{directory}"));
        std::fs::create_dir(&path).unwrap();
        for file in 0..100 {
            std::fs::File::create(path.join(format!("file-{file}.txt"))).unwrap();
        }
    }

    let root = dir.path().to_path_buf();
    let glob = tokio::spawn(async move {
        execute_tool(
            Some(&root),
            None,
            "Glob",
            &serde_json::json!({ "pattern": "**/*.zzz" }),
            30_000,
        )
        .await
    });
    // With one worker, the probe can only be polled during the Glob while
    // the Glob task is parked at an await. An inline synchronous traversal
    // never yields, so the probe cannot complete until the traversal ends.
    let probe = tokio::spawn(async {
        tokio::task::yield_now().await;
    });
    probe.await.unwrap();
    assert!(
            !glob.is_finished(),
            "probe could only run after Glob finished: the Glob body blocked the only async worker (#1071)"
        );

    let result = glob.await.unwrap();
    assert!(result.ok, "glob failed: {:?}", result.content);
    assert_eq!(result.content["count"].as_u64(), Some(0));
}

#[cfg(unix)]
#[tokio::test]
async fn grep_preserves_posix_literal_backslashes_in_workspace_paths() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("src")).unwrap();
    let file = dir.path().join("src").join(r"util\test.ts");
    std::fs::write(&file, "const needle = 1;\n").unwrap();

    let result = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle" }),
        5_000,
    )
    .await;
    assert!(result.ok, "grep failed: {:?}", result.content);
    assert_eq!(
        result.content["matches"][0]["path"].as_str(),
        Some(r"src/util\test.ts")
    );
    assert_eq!(
        result.content["tags"][r"src/util\test.ts"]
            .as_str()
            .map(str::len),
        Some(4)
    );

    let read = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": r"src/util\test.ts" }),
        5_000,
    )
    .await;
    assert!(read.ok, "read failed: {:?}", read.content);
    assert_eq!(read.content["path"].as_str(), Some(r"src/util\test.ts"));
}

#[test]
fn bash_timeout_defaults_at_the_tool_boundary() {
    assert_eq!(
        effective_timeout_ms("Bash", None),
        Some(DEFAULT_BASH_TIMEOUT_MS)
    );
    assert_eq!(
        effective_timeout_ms("Bash", Some(MIN_BASH_TIMEOUT_MS)),
        Some(MIN_BASH_TIMEOUT_MS)
    );
    assert_eq!(effective_timeout_ms("Read", None), None);
}

#[test]
fn bash_timeout_accepts_one_through_six_hour_bound() {
    assert!(validate_bash_timeout_ms(MIN_BASH_TIMEOUT_MS).is_ok());
    assert!(validate_bash_timeout_ms(MAX_BASH_TIMEOUT_MS).is_ok());
    assert!(validate_bash_timeout_ms(MIN_BASH_TIMEOUT_MS - 1).is_err());
    assert!(validate_bash_timeout_ms(MAX_BASH_TIMEOUT_MS + 1).is_err());
}

#[test]
fn runner_config_frame_validation_rejects_malformed_payloads() {
    let config = ToolRunnerStartConfig {
        program: PathBuf::from("resolved-shell"),
        args: vec!["-c".into(), "printf test".into()],
        workspace: PathBuf::from("workspace"),
        scratch_dir: None,
        env_path: None,
        extra_env: Vec::new(),
    };
    let frame = encode_runner_config(&config).unwrap();
    assert_eq!(decode_runner_config(&frame).unwrap().args, config.args);

    let mut wrong_length = frame.clone();
    wrong_length[0] = wrong_length[0].saturating_add(1);
    assert!(decode_runner_config(&wrong_length).is_err());

    let mut invalid_json = (8u32).to_le_bytes().to_vec();
    invalid_json.extend_from_slice(b"not-json");
    assert!(decode_runner_config(&invalid_json).is_err());

    let nul_config = ToolRunnerStartConfig {
        program: PathBuf::from("resolved-shell"),
        args: vec!["bad\0arg".into()],
        workspace: PathBuf::from("workspace"),
        scratch_dir: None,
        env_path: None,
        extra_env: Vec::new(),
    };
    assert!(encode_runner_config(&nul_config).is_err());
}

#[test]
fn windows_tool_runner_flags_follow_the_host_job_capability() {
    assert_eq!(
        windows_tool_runner_creation_flags(true),
        WINDOWS_CREATE_NO_WINDOW | WINDOWS_CREATE_BREAKAWAY_FROM_JOB,
    );
    // A job that withholds JOB_OBJECT_LIMIT_BREAKAWAY_OK rejects the
    // breakaway outright, so the flag must not be requested there.
    assert_eq!(
        windows_tool_runner_creation_flags(false),
        WINDOWS_CREATE_NO_WINDOW,
    );
}

#[cfg(windows)]
#[tokio::test]
async fn windows_bash_termination_does_not_reach_the_host_job() {
    // Whatever job the harness runs in, stopping a Bash command must stay
    // inside the job host-core created for it: a sibling in the harness job
    // must outlive the termination. That is the #1642 contract, where runner
    // cleanup took the Desktop tree with it. Under `cargo test` the harness
    // job withholds JOB_OBJECT_LIMIT_BREAKAWAY_OK, so this also covers the
    // fallback where the runner cannot leave that job.
    use std::os::windows::process::CommandExt;

    let mut sibling = std::process::Command::new("cmd")
        .args(["/c", "ping -n 60 127.0.0.1 >NUL"])
        .creation_flags(WINDOWS_CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("host-job sibling must start");

    let dir = tempfile::tempdir().unwrap();
    let dialect = shell::catalog(None)
        .effective
        .and_then(|shell| shell::dialect_for_id(&shell.id))
        .unwrap_or("posix");
    let command = match dialect {
        "powershell" => "Start-Sleep -Seconds 30",
        "cmd" => "ping -n 31 127.0.0.1 >NUL",
        _ => "sleep 30",
    };
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Bash",
        &serde_json::json!({ "command": command }),
        1_000,
    )
    .await;
    // Without a real termination the sibling check below would be vacuous.
    assert_eq!(
        result.error_code.as_deref(),
        Some("TOOL_TIMEOUT"),
        "a command in a job without breakaway must still run: {:?}",
        result.content,
    );

    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        sibling.try_wait().unwrap().is_none(),
        "stopping a Bash command must not terminate the host's job",
    );
    let _ = sibling.kill();
    let _ = sibling.wait();
}

#[tokio::test]
async fn bash_large_output_does_not_deadlock() {
    // >64KB (OS pipe buffer) must not deadlock the child; reader tasks
    // drain concurrently with wait(). Single line under BUDGET_SHELL so
    // full drainage is observable in the returned stdout.
    let dir = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let command = "[Console]::Out.Write('a' * 80000)";
    #[cfg(not(windows))]
    let command = "head -c 80000 /dev/zero | tr '\\0' 'a'";
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Bash",
        &serde_json::json!({ "command": command }),
        15_000,
    )
    .await;
    assert!(result.ok, "bash tool failed: {:?}", result.content);
    let stdout = result.content["stdout"].as_str().unwrap_or_default();
    assert_eq!(stdout.len(), 80_000, "stdout fully drained");
    assert_eq!(result.content["truncated"].as_bool(), Some(false));
}

#[tokio::test]
async fn bash_nonzero_exit_preserves_output_and_marks_failure() {
    let dir = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let command = "[Console]::Error.Write('diagnostic'); exit 7";
    #[cfg(not(windows))]
    let command = "printf 'diagnostic' >&2; exit 7";
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Bash",
        &serde_json::json!({ "command": command }),
        15_000,
    )
    .await;

    assert!(!result.ok);
    assert_eq!(result.is_error, Some(true));
    assert_eq!(result.error_code.as_deref(), Some("TOOL_FAILED"));
    assert_eq!(result.content["exitCode"].as_i64(), Some(7));
    assert_eq!(result.content["stderr"].as_str(), Some("diagnostic"));
}

#[tokio::test]
async fn bash_over_budget_output_spills_to_scratch() {
    let ws = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let scratch = data.path().join("scratch/session-spill");
    let lines = BUDGET_SHELL.max_lines + 500;
    #[cfg(windows)]
    let command = format!("1..{lines} | ForEach-Object {{ [Console]::Out.WriteLine($_) }}");
    #[cfg(not(windows))]
    let command = format!("seq 1 {lines}");
    let result = execute_tool(
        Some(ws.path()),
        Some(&scratch),
        "Bash",
        &serde_json::json!({ "command": command }),
        30_000,
    )
    .await;
    assert!(result.ok, "bash tool failed: {:?}", result.content);
    assert_eq!(result.content["truncated"].as_bool(), Some(true));
    let stdout = result.content["stdout"].as_str().unwrap();
    assert_eq!(
        stdout.lines().take(2).collect::<Vec<_>>(),
        ["1", "2"],
        "head retained"
    );
    assert!(stdout.contains("[truncated:"), "marker present");

    // The marker names a spill file that holds the whole output.
    let spill_dir = scratch.join("tool-output");
    let spilled: Vec<_> = std::fs::read_dir(&spill_dir).unwrap().flatten().collect();
    assert_eq!(spilled.len(), 1, "one spill file per truncated stream");
    let spill_path = spilled[0].path();
    assert!(
        stdout.contains(&spill_path.display().to_string()),
        "marker points at the spill file: {stdout:?}"
    );
    let full = std::fs::read_to_string(&spill_path).unwrap();
    assert_eq!(full.lines().count(), lines, "spill kept every line");
}

#[tokio::test]
async fn bash_stderr_keeps_the_tail() {
    // A failing command's actionable message is its last line.
    let ws = tempfile::tempdir().unwrap();
    let lines = BUDGET_SHELL_ERR.max_lines + 200;
    #[cfg(windows)]
        let command = format!(
            "1..{lines} | ForEach-Object {{ [Console]::Error.WriteLine($_) }}; [Console]::Error.WriteLine('error: the real problem'); exit 2"
        );
    #[cfg(not(windows))]
    let command = format!("seq 1 {lines} >&2; printf 'error: the real problem\\n' >&2; exit 2");
    let result = execute_tool(
        Some(ws.path()),
        None,
        "Bash",
        &serde_json::json!({ "command": command }),
        30_000,
    )
    .await;
    assert!(!result.ok);
    assert_eq!(result.content["exitCode"].as_i64(), Some(2));
    assert_eq!(result.content["truncated"].as_bool(), Some(true));
    let stderr = result.content["stderr"].as_str().unwrap();
    assert!(
        stderr.trim_end().ends_with("error: the real problem"),
        "tail retained: {:?}",
        &stderr[stderr.len().saturating_sub(120)..]
    );
    assert!(stderr.starts_with("[truncated:"), "marker leads a tail cut");
}

#[tokio::test]
async fn bash_stderr_keeps_the_actual_tail_after_capture_limit() {
    let ws = tempfile::tempdir().unwrap();
    let scratch = tempfile::tempdir().unwrap();
    #[cfg(windows)]
        let command = "[Console]::Error.WriteLine(('x' * 614400) + 'FINAL_ERROR'); [Console]::Out.Write('START' + ('y' * 614400)); exit 1";
    #[cfg(not(windows))]
        let command = "head -c 614400 /dev/zero | tr '\\0' x >&2; echo FINAL_ERROR >&2; printf START; head -c 614400 /dev/zero | tr '\\0' y; exit 1";
    let result = execute_tool(
        Some(ws.path()),
        Some(scratch.path()),
        "Bash",
        &serde_json::json!({ "command": command }),
        30_000,
    )
    .await;
    assert_eq!(result.content["exitCode"], 1);
    assert_eq!(result.content["truncated"], true);
    let stderr = result.content["stderr"].as_str().unwrap();
    let stdout = result.content["stdout"].as_str().unwrap();
    assert!(stderr.trim_end().ends_with("FINAL_ERROR"));
    assert!(stdout.starts_with("START"));
    assert!(stderr.contains("from the start"));
    assert!(stdout.contains("from the end"));

    let spills = std::fs::read_dir(scratch.path().join("tool-output")).unwrap();
    let mut count = 0;
    for entry in spills {
        let path = entry.unwrap().path();
        let saved = std::fs::read_to_string(&path).unwrap();
        assert!(saved.len() <= SPILL_MAX_BYTES);
        if stderr.contains(&path.display().to_string()) {
            assert!(saved.trim_end().ends_with("FINAL_ERROR"));
        } else {
            assert!(stdout.contains(&path.display().to_string()));
            assert!(saved.starts_with("START"));
        }
        count += 1;
    }
    assert_eq!(count, 2);
}

#[test]
fn single_oversized_line_keeps_a_prefix() {
    // Minified bundles are one enormous line: keeping nothing would be
    // worse than keeping a clipped prefix.
    let text = "x".repeat(BUDGET_SEARCH.max_bytes * 2);
    let (out, truncated) = truncate_with_spill(&text, BUDGET_SEARCH, None, "test", None);
    assert!(truncated);
    assert!(out.starts_with(&"x".repeat(1000)));
    assert!(out.contains("no complete line fits"));
    assert!(out.len() < BUDGET_SEARCH.max_bytes + 512);
}

#[tokio::test]
async fn read_paginates_instead_of_refusing_large_files() {
    let dir = tempfile::tempdir().unwrap();
    let big = dir.path().join("big.txt");
    // Comfortably past the 512KB the old implementation refused outright.
    let body: String = (1..=70_000).map(|n| format!("line {n}\n")).collect();
    assert!(body.len() > 512 * 1024);
    std::fs::write(&big, &body).unwrap();

    let first = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "big.txt" }),
        5_000,
    )
    .await;
    assert!(first.ok, "read failed: {:?}", first.content);
    assert_eq!(
        first.content["lineCount"].as_u64(),
        Some(DEFAULT_READ_LINES as u64)
    );
    assert_eq!(first.content["totalLines"].as_u64(), Some(70_000));
    let content = first.content["content"].as_str().unwrap();
    assert!(content.starts_with("[big.txt#"), "{content}");
    assert_eq!(first.content["tag"].as_str().unwrap().len(), 4);
    let plain = plain_read(content);
    assert!(plain.starts_with("line 1\nline 2\n"));
    assert!(plain.ends_with(&format!("line {DEFAULT_READ_LINES}")));
    assert!(content.len() <= BUDGET_SEARCH.max_bytes);
    assert_eq!(
        first.content["truncated"].as_bool(),
        Some(false),
        "a full default window is pagination, not truncation: {:?}",
        first.content["notice"]
    );
    let notice = first.content["notice"].as_str().unwrap();
    assert!(notice.contains("70000 lines total"));
    assert!(notice.contains(&format!("next offset is {DEFAULT_READ_LINES}")));

    let tail = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "big.txt", "offset": 69_998, "limit": 10 }),
        5_000,
    )
    .await;
    assert!(tail.ok, "read failed: {:?}", tail.content);
    assert_eq!(
        plain_read(tail.content["content"].as_str().unwrap()),
        "line 69999\nline 70000"
    );
    assert_eq!(tail.content["totalLines"].as_u64(), Some(70_000));
    assert!(tail.content["notice"]
        .as_str()
        .unwrap()
        .contains("end of file"));
}

#[tokio::test]
async fn read_clips_overlong_lines() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("bundle.min.js"),
        format!("{}\nshort\n", "a".repeat(MAX_LINE_CHARS * 3)),
    )
    .unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "bundle.min.js" }),
        5_000,
    )
    .await;
    assert!(result.ok, "read failed: {:?}", result.content);
    let content = result.content["content"].as_str().unwrap();
    let plain = plain_read(content);
    let first_line = plain.lines().next().unwrap();
    assert_eq!(first_line.chars().count(), MAX_LINE_CHARS);
    assert!(plain.ends_with("\nshort"), "later lines survive: {plain:?}");
    assert!(result.content["notice"]
        .as_str()
        .unwrap()
        .contains(&format!("longer than {MAX_LINE_CHARS} characters")));
    assert_eq!(result.content["truncated"].as_bool(), Some(true));
}

#[tokio::test]
async fn read_does_not_mark_a_filled_window_truncated() {
    let dir = tempfile::tempdir().unwrap();
    let body: String = (1..=120).map(|n| format!("line {n}\n")).collect();
    std::fs::write(dir.path().join("notes.txt"), &body).unwrap();

    let window = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "notes.txt", "offset": 10, "limit": 20 }),
        5_000,
    )
    .await;
    assert!(window.ok, "read failed: {:?}", window.content);
    assert_eq!(window.content["lineCount"].as_u64(), Some(20));
    assert_eq!(window.content["totalLines"].as_u64(), Some(120));
    assert_eq!(window.content["truncated"].as_bool(), Some(false));
    let window_lines: Vec<&str> = window.content["content"]
        .as_str()
        .unwrap()
        .lines()
        .collect();
    assert!(window_lines[0].starts_with("[notes.txt#"));
    assert_eq!(window_lines[1], "11:line 11");
    let notice = window.content["notice"].as_str().unwrap();
    assert!(notice.contains("next offset is 30"), "{notice}");
    assert!(!notice.contains("use Grep"), "{notice}");

    let whole = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "notes.txt" }),
        5_000,
    )
    .await;
    assert!(whole.ok, "read failed: {:?}", whole.content);
    assert_eq!(whole.content["lineCount"].as_u64(), Some(120));
    assert_eq!(whole.content["truncated"].as_bool(), Some(false));
    assert!(whole.content["notice"]
        .as_str()
        .unwrap()
        .contains("end of file"));
}

#[tokio::test]
async fn read_rejects_binary_content() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("blob.dat"), b"\x00\x01\x02binary").unwrap();
    std::fs::write(dir.path().join("blob"), b"text\x00\x00\x00\x01\x02\x03").unwrap();
    for name in ["blob.dat", "blob"] {
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": name }),
            5_000,
        )
        .await;
        assert!(!result.ok, "{name} should be refused");
        assert_eq!(
            result.error_code.as_deref(),
            Some("TOOL_BINARY_CONTENT"),
            "{name}"
        );
    }
}

#[tokio::test]
async fn read_powershell_utf16le_log() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("build.log");
    let mut log = vec![0xff, 0xfe];
    log.extend(
        "build passed\r\nnext line\r\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes),
    );
    std::fs::write(&path, log).unwrap();

    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "build.log" }),
        5_000,
    )
    .await;
    assert!(
        result.ok,
        "UTF-16LE log should be readable: {:?}",
        result.content
    );
    assert!(result.content["content"]
        .as_str()
        .unwrap()
        .contains("build passed"));
    assert!(result.content["content"]
        .as_str()
        .unwrap()
        .contains("2:next line"));

    let tag = result.content["tag"].as_str().unwrap();
    let edit = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "build.log",
            "tag": tag,
            "ops": "PUT 2.=2:\n+final line\n"
        }),
        5_000,
    )
    .await;
    assert!(edit.ok, "UTF-16LE edit failed: {:?}", edit.content);
    let written = std::fs::read(path).unwrap();
    let mut expected = vec![0xff, 0xfe];
    expected.extend(
        "build passed\r\nfinal line\r\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes),
    );
    assert_eq!(written, expected);
    assert_eq!(
        hashline::normalize_file(&written).text,
        "build passed\nfinal line\n"
    );
}

#[tokio::test]
async fn read_and_edit_utf16be_chinese_text() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("status.log");
    let mut log = vec![0xfe, 0xff];
    log.extend("开始\n完成\n".encode_utf16().flat_map(u16::to_be_bytes));
    std::fs::write(&path, log).unwrap();

    let read = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "status.log" }),
        5_000,
    )
    .await;
    assert!(read.ok, "UTF-16BE Read failed: {:?}", read.content);
    let content = read.content["content"].as_str().unwrap();
    assert!(content.contains("1:开始"));
    assert!(content.contains("2:完成"));

    let edit = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "status.log",
            "tag": read.content["tag"],
            "ops": "PUT 2.=2:\n+已完成\n"
        }),
        5_000,
    )
    .await;
    assert!(edit.ok, "UTF-16BE Edit failed: {:?}", edit.content);
    let written = std::fs::read(path).unwrap();
    let mut expected = vec![0xfe, 0xff];
    expected.extend("开始\n已完成\n".encode_utf16().flat_map(u16::to_be_bytes));
    assert_eq!(written, expected);
    assert_eq!(hashline::normalize_file(&written).text, "开始\n已完成\n");
}

#[tokio::test]
async fn read_returns_image_blocks_for_image_files() {
    // Minimal real signatures so the sniffing branch is exercised.
    let png = b"\x89PNG\r\n\x1a\nfake-png-body";
    let jpeg = b"\xff\xd8\xff\xe0fake-jpeg-body";
    let gif = b"GIF89a\x01\x00\x01\x00fake-gif-body";
    let webp = b"RIFF\x00\x00\x00\x00WEBPVP8 fake-webp-body";
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.png"), png).unwrap();
    std::fs::write(dir.path().join("b.jpeg"), jpeg).unwrap();
    std::fs::write(dir.path().join("c.gif"), gif).unwrap();
    std::fs::write(dir.path().join("d.webp"), webp).unwrap();

    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "a.png" }),
        5_000,
    )
    .await;
    assert!(
        result.ok,
        "png should read as an image block: {:?}",
        result.error_code
    );
    let content = result.content.as_object().expect("object result");
    let images = content["images"].as_array().expect("images array");
    assert_eq!(images.len(), 1);
    assert_eq!(images[0]["mimeType"], "image/png");
    use base64::Engine as _;
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(images[0]["data"].as_str().unwrap())
            .unwrap(),
        png
    );
    assert!(content["text"].as_str().unwrap().contains("a.png"));

    for name in ["b.jpeg", "c.gif", "d.webp"] {
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": name }),
            5_000,
        )
        .await;
        assert!(result.ok, "{name} should read as an image block");
    }
}

#[tokio::test]
async fn read_refuses_image_extension_with_non_image_bytes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("fake.png"), b"plain text, not a png").unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "fake.png" }),
        5_000,
    )
    .await;
    assert!(!result.ok);
    assert_eq!(result.error_code.as_deref(), Some("TOOL_BINARY_CONTENT"));
}

#[tokio::test]
async fn read_refuses_oversized_images() {
    let dir = tempfile::tempdir().unwrap();
    let mut big = vec![0u8; 10_000_001];
    big[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    let path = dir.path().join("big.png");
    std::fs::write(&path, &big).unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "big.png" }),
        5_000,
    )
    .await;
    assert!(!result.ok);
    assert_eq!(result.error_code.as_deref(), Some("TOOL_FAILED"));

    // Simulate the file growing after metadata was checked: the bounded
    // read must still reject it without trusting the stale size argument.
    let error = read_image_block(&path, "big.png", 1, "image/png").unwrap_err();
    assert_eq!(error.0, "TOOL_FAILED");
}

#[tokio::test]
async fn read_refuses_images_past_the_pixel_limit() {
    // A small, valid PNG header for a 780 x 14182 full-page screenshot.
    let mut tall = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR".to_vec();
    tall.extend(780u32.to_be_bytes());
    tall.extend(14182u32.to_be_bytes());
    tall.extend([8, 2, 0, 0, 0]);
    let mut wide = tall.clone();
    wide[16..24].copy_from_slice(&[0, 0, 0x1f, 0x40, 0, 0, 0x03, 0x0c]);
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("page.png"), &tall).unwrap();
    std::fs::write(dir.path().join("edge.png"), &wide).unwrap();

    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "page.png" }),
        5_000,
    )
    .await;
    assert!(!result.ok);
    assert_eq!(result.error_code.as_deref(), Some("TOOL_FAILED"));
    assert!(result.content.to_string().contains("780x14182 px"));

    // Exactly at the limit is still inlined.
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "edge.png" }),
        5_000,
    )
    .await;
    assert!(result.ok, "8000 x 780 should inline: {}", result.content);
}

#[tokio::test]
async fn security_denylist_blocks_read_write_edit_and_hides_search_results() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(".env"), "SECRET_TOKEN=needle\n").unwrap();
    std::fs::write(dir.path().join(".env.example"), "SECRET_TOKEN=needle\n").unwrap();
    std::fs::write(dir.path().join("server.pem"), "needle\n").unwrap();
    std::fs::write(
        dir.path().join(".npmrc"),
        "//registry.npmjs.org/:_authToken=needle\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join(".NPMRC"),
        "//registry.npmjs.org/:_authToken=needle\n",
    )
    .unwrap();
    std::fs::write(dir.path().join("notes.txt"), "needle\n").unwrap();

    let read = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": ".env" }),
        5_000,
    )
    .await;
    assert!(!read.ok);
    assert_eq!(read.error_code.as_deref(), Some("WORKSPACE_PATH_DENIED"));

    for path in [".npmrc", ".NPMRC"] {
        let read = execute_tool(
            Some(dir.path()),
            None,
            "Read",
            &serde_json::json!({ "path": path }),
            5_000,
        )
        .await;
        assert_eq!(
            read.error_code.as_deref(),
            Some("WORKSPACE_PATH_DENIED"),
            "{path}"
        );
    }

    let write_npmrc = execute_tool(
        Some(dir.path()),
        None,
        "Write",
        &serde_json::json!({ "path": ".npmrc", "content": "//registry/:_authToken=hidden" }),
        5_000,
    )
    .await;
    assert_eq!(
        write_npmrc.error_code.as_deref(),
        Some("WORKSPACE_PATH_DENIED")
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join(".npmrc")).unwrap(),
        "//registry.npmjs.org/:_authToken=needle\n",
    );

    // An explicit outside-path grant does not lift the denylist either.
    let external = execute_tool_with_path_access(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": ".env" }),
        ToolExecutionOptions {
            timeout_ms: Some(5_000),
            bash_options: None,
            allow_external_paths: true,
            hashline: None,
            visualization_root: None,
        },
    )
    .await;
    assert_eq!(
        external.error_code.as_deref(),
        Some("WORKSPACE_PATH_DENIED")
    );

    let example = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": ".env.example" }),
        5_000,
    )
    .await;
    assert!(example.ok, "templates stay readable: {:?}", example.content);

    let write = execute_tool(
        Some(dir.path()),
        None,
        "Write",
        &serde_json::json!({ "path": "keys/id_rsa", "content": "x" }),
        5_000,
    )
    .await;
    assert_eq!(write.error_code.as_deref(), Some("WORKSPACE_PATH_DENIED"));
    assert!(!dir.path().join("keys/id_rsa").exists());

    let grep = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle" }),
        5_000,
    )
    .await;
    let shown = grep.content.to_string();
    assert!(shown.contains("notes.txt"), "{shown}");
    assert!(shown.contains(".env.example"), "{shown}");
    assert!(!shown.contains("\".env\""), "{shown}");
    assert!(!shown.contains("server.pem"), "{shown}");
    assert!(!shown.to_ascii_lowercase().contains("npmrc"), "{shown}");

    let glob = execute_tool(
        Some(dir.path()),
        None,
        "Glob",
        &serde_json::json!({ "pattern": "**/*" }),
        5_000,
    )
    .await;
    let shown = glob.content.to_string();
    assert!(shown.contains("notes.txt"), "{shown}");
    assert!(!shown.contains("server.pem"), "{shown}");
    assert!(!shown.contains("\".env\""), "{shown}");
    assert!(!shown.to_ascii_lowercase().contains("npmrc"), "{shown}");
}

#[tokio::test]
async fn default_ignores_and_workspace_ignore_file_hide_unscoped_walks_only() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
    std::fs::write(dir.path().join("node_modules/pkg/index.js"), "needle\n").unwrap();
    std::fs::create_dir_all(dir.path().join("generated")).unwrap();
    std::fs::write(dir.path().join("generated/out.txt"), "needle\n").unwrap();
    std::fs::write(dir.path().join("debug.log"), "needle\n").unwrap();
    std::fs::write(dir.path().join("src.txt"), "needle\n").unwrap();
    std::fs::write(dir.path().join(".pi-desktopignore"), "generated/\n").unwrap();

    let unscoped = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle", "outputMode": "filesWithMatches" }),
        5_000,
    )
    .await;
    let shown = unscoped.content.to_string();
    assert!(shown.contains("src.txt"), "{shown}");
    assert!(
        !shown.contains("node_modules"),
        "app defaults hide dependency trees: {shown}"
    );
    assert!(
        !shown.contains("generated"),
        ".pi-desktopignore is honored: {shown}"
    );
    assert!(
        !shown.contains("debug.log"),
        "*.log is an app default: {shown}"
    );

    for path in ["node_modules/pkg", "generated"] {
        let scoped = execute_tool(
            Some(dir.path()),
            None,
            "Grep",
            &serde_json::json!({ "pattern": "needle", "path": path }),
            5_000,
        )
        .await;
        assert_eq!(
            scoped.content["count"].as_u64(),
            Some(1),
            "an explicit path opts back in for {path}: {:?}",
            scoped.content
        );
    }
}

#[tokio::test]
async fn read_rejects_directories_as_invalid_arguments_with_glob_guidance() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("src/nested")).unwrap();

    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "src" }),
        5_000,
    )
    .await;

    assert!(!result.ok);
    assert_eq!(result.error_code.as_deref(), Some("INVALID_ARGUMENT"));
    let error = result.content["error"].as_str().unwrap_or_default();
    assert!(error.contains("Read requires a file"));
    assert!(error.contains("use Glob"));
    assert!(error.contains("pattern=\"**/*\""));
    assert_eq!(result.content["suggestedTool"].as_str(), Some("Glob"));
    assert_eq!(
        result.content["suggestedArgs"]["path"].as_str(),
        Some("src")
    );
    assert_eq!(
        result.content["suggestedArgs"]["pattern"].as_str(),
        Some("**/*")
    );
}

#[tokio::test]
async fn approved_external_paths_work_for_read_and_search_tools() {
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(outside.path().join("src")).unwrap();
    let file = outside.path().join("src/outside.rs");
    std::fs::write(&file, "const needle = 1;\n").unwrap();
    let canonical_file = simple_canonicalize(&file).unwrap();

    let read = execute_tool_with_path_access(
        Some(workspace.path()),
        None,
        "Read",
        &serde_json::json!({ "path": file.to_str().unwrap() }),
        ToolExecutionOptions {
            timeout_ms: None,
            bash_options: None,
            allow_external_paths: true,
            hashline: None,
            visualization_root: None,
        },
    )
    .await;
    assert!(read.ok, "external read failed: {:?}", read.content);
    assert_eq!(read.content["root"].as_str(), Some("external"));
    assert_eq!(
        plain_read(read.content["content"].as_str().unwrap()),
        "const needle = 1;"
    );

    let grep = execute_tool_with_path_access(
        Some(workspace.path()),
        None,
        "Grep",
        &serde_json::json!({
            "pattern": "needle",
            "path": outside.path().to_str().unwrap(),
        }),
        ToolExecutionOptions {
            timeout_ms: None,
            bash_options: None,
            allow_external_paths: true,
            hashline: None,
            visualization_root: None,
        },
    )
    .await;
    assert!(grep.ok, "external grep failed: {:?}", grep.content);
    assert_eq!(grep.content["count"].as_u64(), Some(1));
    assert_eq!(
        grep.content["matches"][0]["path"].as_str(),
        Some(canonical_file.to_str().unwrap())
    );

    let exact_grep = execute_tool_with_path_access(
        Some(workspace.path()),
        None,
        "Grep",
        &serde_json::json!({
            "pattern": "needle",
            "path": file.to_str().unwrap(),
        }),
        ToolExecutionOptions {
            timeout_ms: None,
            bash_options: None,
            allow_external_paths: true,
            hashline: None,
            visualization_root: None,
        },
    )
    .await;
    assert!(
        exact_grep.ok,
        "external exact-file grep failed: {:?}",
        exact_grep.content
    );
    assert_eq!(exact_grep.content["count"].as_u64(), Some(1));
    assert_eq!(
        exact_grep.content["matches"][0]["path"].as_str(),
        Some(canonical_file.to_str().unwrap())
    );

    let glob = execute_tool_with_path_access(
        Some(workspace.path()),
        None,
        "Glob",
        &serde_json::json!({
            "pattern": "*.rs",
            "path": outside.path().join("src").to_str().unwrap(),
        }),
        ToolExecutionOptions {
            timeout_ms: None,
            bash_options: None,
            allow_external_paths: true,
            hashline: None,
            visualization_root: None,
        },
    )
    .await;
    assert!(glob.ok, "external glob failed: {:?}", glob.content);
    assert_eq!(glob.content["count"].as_u64(), Some(1));
    assert_eq!(
        glob.content["matches"][0].as_str(),
        Some(canonical_file.to_str().unwrap())
    );
}

#[tokio::test]
async fn approved_external_paths_work_for_write_and_edit() {
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let file = outside.path().join("outside.txt");

    let write = execute_tool_with_path_access(
        Some(workspace.path()),
        None,
        "Write",
        &serde_json::json!({ "path": file.to_str().unwrap(), "content": "before" }),
        ToolExecutionOptions {
            timeout_ms: None,
            bash_options: None,
            allow_external_paths: true,
            hashline: None,
            visualization_root: None,
        },
    )
    .await;
    assert!(write.ok, "external write failed: {:?}", write.content);
    assert_eq!(write.content["root"].as_str(), Some("external"));

    let tag = write.content["tag"].as_str().unwrap();
    let edit = execute_tool_with_path_access(
        Some(workspace.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": file.to_str().unwrap(),
            "tag": tag,
            "ops": "PUT 1.=1:\n+after\n",
        }),
        ToolExecutionOptions {
            timeout_ms: None,
            bash_options: None,
            allow_external_paths: true,
            hashline: None,
            visualization_root: None,
        },
    )
    .await;
    assert!(edit.ok, "external edit failed: {:?}", edit.content);
    assert_eq!(edit.content["root"].as_str(), Some("external"));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "after");
}

#[tokio::test]
async fn grep_scopes_clips_and_bounds_results() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("src")).unwrap();
    std::fs::create_dir_all(dir.path().join("dist")).unwrap();
    std::fs::write(dir.path().join("src/a.ts"), "const needle = 1;\n").unwrap();
    std::fs::write(dir.path().join("src/b.md"), "needle in markdown\n").unwrap();
    std::fs::write(
        dir.path().join("dist/bundle.js"),
        format!("needle{}\n", "!".repeat(MAX_LINE_CHARS * 4)),
    )
    .unwrap();

    let scoped = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle", "path": "src", "include": "*.ts" }),
        5_000,
    )
    .await;
    assert!(scoped.ok, "grep failed: {:?}", scoped.content);
    assert_eq!(scoped.content["count"].as_u64(), Some(1));
    assert_eq!(
        scoped.content["matches"][0]["path"].as_str(),
        Some("src/a.ts")
    );

    // An overlong minified hit is clipped instead of carrying the bundle.
    let clipped = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle", "path": "dist" }),
        5_000,
    )
    .await;
    assert!(clipped.ok, "grep failed: {:?}", clipped.content);
    let text = clipped.content["matches"][0]["text"].as_str().unwrap();
    assert_eq!(text.chars().count(), MAX_LINE_CHARS);
    assert!(clipped.content["notice"]
        .as_str()
        .unwrap()
        .contains("were cut"));

    let files = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle", "outputMode": "filesWithMatches" }),
        5_000,
    )
    .await;
    assert!(files.ok, "grep failed: {:?}", files.content);
    let listed: Vec<&str> = files.content["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    // `dist/` is an app-default ignore (spec 15 §4): the unscoped walk
    // lists the two source files, and the explicit `path: dist` search
    // above is how a caller opts back in.
    assert_eq!(listed.len(), 2, "every file listed once: {listed:?}");

    // Providers sometimes normalize the camel-case enum into a shell-style
    // spelling. Keep the canonical schema while accepting those harmless
    // compatibility aliases at the host boundary.
    let aliased_files = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({
            "pattern": "needle",
            "outputMode": "files_with_matches",
        }),
        5_000,
    )
    .await;
    assert!(
        aliased_files.ok,
        "grep alias failed: {:?}",
        aliased_files.content
    );
    assert_eq!(aliased_files.content["files"].as_array().unwrap().len(), 2);

    let counts = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle", "path": "src", "outputMode": "count" }),
        5_000,
    )
    .await;
    assert!(counts.ok, "grep failed: {:?}", counts.content);
    assert_eq!(counts.content["count"].as_u64(), Some(2));
    assert_eq!(counts.content["counts"].as_array().unwrap().len(), 2);

    let single_file = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({
            "pattern": "needle",
            "path": "src/a.ts",
            "include": "*.ts",
        }),
        5_000,
    )
    .await;
    assert!(
        single_file.ok,
        "single-file grep failed: {:?}",
        single_file.content
    );
    assert_eq!(single_file.content["count"].as_u64(), Some(1));
    assert_eq!(
        single_file.content["matches"][0]["path"].as_str(),
        Some("src/a.ts")
    );

    let excluded_file = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({
            "pattern": "needle",
            "path": "src/a.ts",
            "include": "*.md",
        }),
        5_000,
    )
    .await;
    assert!(excluded_file.ok);
    assert_eq!(excluded_file.content["count"].as_u64(), Some(0));
}

#[tokio::test]
async fn grep_head_limit_bounds_hits() {
    let dir = tempfile::tempdir().unwrap();
    let body: String = (0..500).map(|_| "needle\n").collect();
    std::fs::write(dir.path().join("many.txt"), body).unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle", "headLimit": 5 }),
        5_000,
    )
    .await;
    assert!(result.ok, "grep failed: {:?}", result.content);
    assert_eq!(result.content["count"].as_u64(), Some(5));
    assert_eq!(result.content["truncated"].as_bool(), Some(true));
    assert!(result.content["notice"]
        .as_str()
        .unwrap()
        .contains("headLimit"));
}

fn write_fake_rg(dir: &std::path::Path, script: &str) -> std::path::PathBuf {
    #[cfg(windows)]
    {
        let path = dir.join("rg.cmd");
        std::fs::write(&path, script.replace('\n', "\r\n")).unwrap();
        path
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("rg");
        std::fs::write(&path, format!("#!/bin/sh\n{script}")).unwrap();
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).unwrap();
        path
    }
}

#[tokio::test]
async fn grep_uses_injected_rg_when_present() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.txt"), "needle in workspace\n").unwrap();
    let fake_dir = tempfile::tempdir().unwrap();
    let rg = write_fake_rg(
        fake_dir.path(),
        if cfg!(windows) {
            "@echo off\necho {\"type\":\"match\",\"data\":{\"path\":{\"text\":\"from-rg.txt\"},\"line_number\":1,\"lines\":{\"text\":\"hello from rg\"}}}\nexit /b 0\n"
        } else {
            "printf '%s\\n' '{\"type\":\"match\",\"data\":{\"path\":{\"text\":\"from-rg.txt\"},\"line_number\":1,\"lines\":{\"text\":\"hello from rg\"}}}'\n"
        },
    );
    let _guard = grep_rg::install_test_rg(rg);
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle" }),
        5_000,
    )
    .await;
    assert!(result.ok, "grep failed: {:?}", result.content);
    assert_eq!(result.content["count"].as_u64(), Some(1));
    assert_eq!(
        result.content["matches"][0]["path"].as_str(),
        Some("from-rg.txt")
    );
    assert_eq!(
        result.content["matches"][0]["text"].as_str(),
        Some("hello from rg")
    );
}

#[tokio::test]
async fn grep_falls_back_when_rg_exits_with_error() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.txt"), "needle in workspace\n").unwrap();
    let fake_dir = tempfile::tempdir().unwrap();
    let rg = write_fake_rg(
        fake_dir.path(),
        if cfg!(windows) {
            "@echo off\nexit /b 2\n"
        } else {
            "exit 2\n"
        },
    );
    let _guard = grep_rg::install_test_rg(rg);
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle" }),
        5_000,
    )
    .await;
    assert!(result.ok, "grep failed: {:?}", result.content);
    assert_eq!(result.content["count"].as_u64(), Some(1));
    assert_eq!(result.content["matches"][0]["path"].as_str(), Some("a.txt"));
}

#[tokio::test]
async fn grep_system_rg_honors_scoped_ignore_and_head_limit() {
    let Some(rg) = super::shell::find_user_program("rg") else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(".ignore"), "node_modules\n").unwrap();
    std::fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
    std::fs::write(
        dir.path().join("node_modules/pkg/index.js"),
        "export const needle = 1;\n",
    )
    .unwrap();
    let body: String = (0..50).map(|_| "needle\n").collect();
    std::fs::write(dir.path().join("many.txt"), body).unwrap();

    let _guard = grep_rg::install_test_rg(rg);
    let unscoped = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle" }),
        5_000,
    )
    .await;
    assert_eq!(
        unscoped.content["count"].as_u64(),
        Some(50),
        "ignored tree stays hidden: {:?}",
        unscoped.content
    );

    let scoped = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle", "path": "node_modules/pkg" }),
        5_000,
    )
    .await;
    assert_eq!(
        scoped.content["count"].as_u64(),
        Some(1),
        "named ignored tree is searchable: {:?}",
        scoped.content
    );

    let limited = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle", "path": "many.txt", "headLimit": 5 }),
        5_000,
    )
    .await;
    assert_eq!(limited.content["count"].as_u64(), Some(5));
    assert_eq!(limited.content["truncated"].as_bool(), Some(true));
}

#[tokio::test]
async fn search_reaches_explicitly_named_ignored_directories() {
    // The measured failure: the agent asked about a package under
    // node_modules, got nothing back because the workspace ignore rules
    // filtered it, and fell back to hand-rolled shell pipelines. Uses
    // `.ignore` rather than `.gitignore` because the `ignore` crate only
    // honors the latter inside a real git repo; `parents(false)` governs
    // both the same way.
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join(".ignore"), "node_modules\n").unwrap();
    std::fs::create_dir_all(dir.path().join("node_modules/pkg")).unwrap();
    std::fs::write(
        dir.path().join("node_modules/pkg/index.js"),
        "export const needle = 1;\n",
    )
    .unwrap();

    let unscoped = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle" }),
        5_000,
    )
    .await;
    assert_eq!(
        unscoped.content["count"].as_u64(),
        Some(0),
        "ignored by default"
    );

    let scoped = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle", "path": "node_modules/pkg" }),
        5_000,
    )
    .await;
    assert_eq!(
        scoped.content["count"].as_u64(),
        Some(1),
        "reachable when named"
    );

    let globbed = execute_tool(
        Some(dir.path()),
        None,
        "Glob",
        &serde_json::json!({ "pattern": "*.js", "path": "node_modules/pkg" }),
        5_000,
    )
    .await;
    assert_eq!(globbed.content["count"].as_u64(), Some(1));
    assert_eq!(
        globbed.content["matches"][0].as_str(),
        Some("node_modules/pkg/index.js")
    );
}

#[tokio::test]
async fn glob_orders_by_mtime_and_bounds_entries() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["old.rs", "mid.rs", "new.rs"] {
        std::fs::write(dir.path().join(name), "fn main() {}\n").unwrap();
        // Coarse filesystem mtime resolution needs a real gap.
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Glob",
        &serde_json::json!({ "pattern": "*.rs" }),
        5_000,
    )
    .await;
    assert!(result.ok, "glob failed: {:?}", result.content);
    let matches: Vec<&str> = result.content["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert_eq!(matches, vec!["new.rs", "mid.rs", "old.rs"]);

    let limited = execute_tool(
        Some(dir.path()),
        None,
        "Glob",
        &serde_json::json!({ "pattern": "*.rs", "limit": 1 }),
        5_000,
    )
    .await;
    assert_eq!(limited.content["count"].as_u64(), Some(1));
    assert_eq!(limited.content["truncated"].as_bool(), Some(true));

    let file_path = execute_tool(
        Some(dir.path()),
        None,
        "Glob",
        &serde_json::json!({ "pattern": "*.rs", "path": "new.rs" }),
        5_000,
    )
    .await;
    assert!(!file_path.ok);
    assert_eq!(file_path.error_code.as_deref(), Some("INVALID_ARGUMENT"));
    assert!(file_path.content["error"]
        .as_str()
        .unwrap_or_default()
        .contains("not a directory"));
}

#[tokio::test]
async fn glob_normalizes_redundant_leading_current_directory_segments() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("src")).unwrap();
    std::fs::write(dir.path().join("src/app.ts"), "export {}\n").unwrap();
    std::fs::write(dir.path().join("src/readme.md"), "docs\n").unwrap();
    std::fs::write(dir.path().join("package.json"), "{}\n").unwrap();
    std::fs::write(dir.path().join("src/package.json"), "{}\n").unwrap();

    for pattern in ["./src/*.ts", "./src/**/*.ts", "././src/*.ts"] {
        let result = execute_tool(
            Some(dir.path()),
            None,
            "Glob",
            &serde_json::json!({ "pattern": pattern }),
            5_000,
        )
        .await;
        assert!(result.ok, "glob {pattern:?} failed: {:?}", result.content);
        assert_eq!(result.content["count"].as_u64(), Some(1));
        assert_eq!(result.content["matches"][0].as_str(), Some("src/app.ts"));
    }

    let basename_pattern = execute_tool(
        Some(dir.path()),
        None,
        "Glob",
        &serde_json::json!({ "pattern": "./*.json" }),
        5_000,
    )
    .await;
    assert!(
        basename_pattern.ok,
        "glob failed: {:?}",
        basename_pattern.content
    );
    let mut matches: Vec<&str> = basename_pattern.content["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_str().unwrap())
        .collect();
    matches.sort_unstable();
    assert_eq!(matches, vec!["package.json", "src/package.json"]);
}

#[tokio::test]
async fn search_skips_nested_vcs_metadata_but_allows_an_explicit_vcs_root() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("ordinary.txt"), "needle\n").unwrap();
    std::fs::create_dir_all(dir.path().join(".github/workflows")).unwrap();
    std::fs::write(dir.path().join(".github/workflows/ci.yml"), "needle\n").unwrap();
    for vcs in [".git", ".svn", ".hg", ".jj"] {
        let nested = dir.path().join(vcs).join("metadata.txt");
        std::fs::create_dir_all(nested.parent().unwrap()).unwrap();
        std::fs::write(nested, "needle\n").unwrap();
    }

    let globbed = execute_tool(
        Some(dir.path()),
        None,
        "Glob",
        &serde_json::json!({ "pattern": "*.txt" }),
        5_000,
    )
    .await;
    assert!(globbed.ok, "glob failed: {:?}", globbed.content);
    assert_eq!(
        globbed.content["matches"],
        serde_json::json!(["ordinary.txt"])
    );

    let searched = execute_tool(
        Some(dir.path()),
        None,
        "Grep",
        &serde_json::json!({ "pattern": "needle" }),
        5_000,
    )
    .await;
    assert!(searched.ok, "grep failed: {:?}", searched.content);
    let paths: Vec<&str> = searched.content["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|match_| match_["path"].as_str().unwrap())
        .collect();
    assert_eq!(paths, vec![".github/workflows/ci.yml", "ordinary.txt"]);

    let explicit = execute_tool(
        Some(dir.path()),
        None,
        "Glob",
        &serde_json::json!({ "pattern": "*.txt", "path": ".git" }),
        5_000,
    )
    .await;
    assert!(
        explicit.ok,
        "explicit VCS root failed: {:?}",
        explicit.content
    );
    assert_eq!(
        explicit.content["matches"],
        serde_json::json!([".git/metadata.txt"])
    );
}

#[test]
fn tool_defs_advertise_the_scoping_parameters() {
    // The model only reaches for these instead of Bash if it can see them.
    let defs = builtin_tool_defs();
    let by_name = |name: &str| -> Value {
        defs.as_array()
            .unwrap()
            .iter()
            .find(|def| def["name"] == name)
            .unwrap()
            .clone()
    };
    let read = by_name("Read");
    assert!(read["parameters"]["properties"]["offset"].is_object());
    assert!(read["parameters"]["properties"]["limit"].is_object());
    let grep = by_name("Grep");
    for param in ["path", "include", "outputMode", "headLimit"] {
        assert!(
            grep["parameters"]["properties"][param].is_object(),
            "Grep advertises {param}"
        );
    }
    assert!(by_name("Glob")["parameters"]["properties"]["limit"].is_object());
    assert!(read["description"].as_str().unwrap().contains("2000 lines"));
    let edit = by_name("Edit");
    assert!(edit["parameters"]["properties"]["tag"].is_object());
    assert!(edit["parameters"]["properties"]["ops"].is_object());
    assert!(edit["description"]
        .as_str()
        .unwrap()
        .contains("PUT 48.=48:` followed by a `+replacement` row"));
    assert!(edit["description"]
        .as_str()
        .unwrap()
        .contains("PUT 48.=48` followed by `+` rows is invalid"));
    assert!(edit["description"]
        .as_str()
        .unwrap()
        .contains("classify the error"));
    assert!(edit["parameters"]["required"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == "tag"));
    assert!(read["description"]
        .as_str()
        .unwrap()
        .contains("truncated` is true only when this window was cut"));
    assert!(read["description"]
        .as_str()
        .unwrap()
        .contains("never accepts a directory"));
    assert!(grep["parameters"]["properties"]["path"]["description"]
        .as_str()
        .unwrap()
        .contains("File or directory"));
}

#[tokio::test]
async fn write_and_read_in_scratch_root() {
    let ws = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    // Not created up front: execute_tool creates it lazily for Write.
    let scratch = data.path().join("scratch/session-1");
    let target = scratch.join("notes/tmp.txt");
    let write = execute_tool(
        Some(ws.path()),
        Some(&scratch),
        "Write",
        &serde_json::json!({ "path": target.to_str().unwrap(), "content": "scratch!" }),
        5_000,
    )
    .await;
    assert!(write.ok, "scratch write failed: {:?}", write.content);
    assert_eq!(write.content["root"].as_str(), Some("scratch"));
    // Workspace stayed clean.
    assert_eq!(std::fs::read_dir(ws.path()).unwrap().count(), 0);

    let read = execute_tool(
        Some(ws.path()),
        Some(&scratch),
        "Read",
        &serde_json::json!({ "path": target.to_str().unwrap() }),
        5_000,
    )
    .await;
    assert!(read.ok, "scratch read failed: {:?}", read.content);
    assert_eq!(
        plain_read(read.content["content"].as_str().unwrap()),
        "scratch!"
    );
    assert_eq!(read.content["root"].as_str(), Some("scratch"));
}

#[tokio::test]
async fn workspace_write_reports_workspace_root() {
    let ws = tempfile::tempdir().unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let result = execute_tool(
        Some(ws.path()),
        Some(scratch.path()),
        "Write",
        &serde_json::json!({ "path": "a.txt", "content": "hi" }),
        5_000,
    )
    .await;
    assert!(result.ok);
    assert_eq!(result.content["root"].as_str(), Some("workspace"));
    assert_eq!(result.content["path"].as_str(), Some("a.txt"));
}

#[tokio::test]
async fn edit_rejects_a_stale_tag_and_applies_a_live_one() {
    let ws = tempfile::tempdir().unwrap();
    let target = ws.path().join("note.txt");
    std::fs::write(&target, "before\nafter\n").unwrap();

    let missing_tag = execute_tool(
        Some(ws.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "note.txt",
            "ops": "PUT 1.=1:\n+BEFORE\n"
        }),
        5_000,
    )
    .await;
    assert!(!missing_tag.ok);
    assert_eq!(missing_tag.error_code.as_deref(), Some("EDIT_TAG_REQUIRED"));

    let stale = execute_tool(
        Some(ws.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "note.txt",
            "tag": "0000",
            "ops": "PUT 1.=1:\n+BEFORE\n"
        }),
        5_000,
    )
    .await;
    assert!(!stale.ok);
    assert_eq!(stale.error_code.as_deref(), Some("EDIT_TAG_MISMATCH"));

    let read = execute_tool(
        Some(ws.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "note.txt" }),
        5_000,
    )
    .await;
    let tag = read.content["tag"].as_str().unwrap();
    let ok = execute_tool(
        Some(ws.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "note.txt",
            "tag": tag,
            "ops": "PUT 1.=1:\n+BEFORE\n"
        }),
        5_000,
    )
    .await;
    assert!(ok.ok, "live-tag edit failed: {:?}", ok.content);
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "BEFORE\nafter\n");
}

#[cfg(unix)]
#[tokio::test]
async fn bash_inherits_user_login_path() {
    // D181: the Bash tool runs with the user's login-shell PATH so nvm /
    // Homebrew tools resolve; when no probe is possible it falls back to
    // the host PATH (still non-empty for the spawned bash).
    let dir = tempfile::tempdir().unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Bash",
        &serde_json::json!({ "command": "printf %s \"$PATH\"" }),
        15_000,
    )
    .await;
    assert!(result.ok, "bash failed: {:?}", result.content);
    let stdout = result.content["stdout"].as_str().unwrap_or_default();
    if let Some(user_path) = shell::user_login_path() {
        // `bash -lc` re-runs the bash profile at startup; conda/brew
        // hooks may prepend, dedupe, or reorder entries, so assert every
        // injected entry survives rather than the exact ordering.
        let injected: std::collections::HashSet<&str> = user_path.split(':').collect();
        let actual: std::collections::HashSet<&str> = stdout.split(':').collect();
        assert!(
            injected.is_subset(&actual),
            "every injected login-PATH entry is present"
        );
    } else {
        assert!(!stdout.is_empty(), "falls back to host PATH");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn bash_exposes_scratch_dir_env() {
    let ws = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let scratch = data.path().join("scratch/session-2");
    let result = execute_tool(
        Some(ws.path()),
        Some(&scratch),
        "Bash",
        &serde_json::json!({ "command": "printf %s \"$PI_SCRATCH_DIR\"" }),
        15_000,
    )
    .await;
    assert!(result.ok, "bash failed: {:?}", result.content);
    assert_eq!(
        result.content["stdout"].as_str(),
        Some(scratch.to_str().unwrap())
    );
    assert!(scratch.is_dir(), "scratch dir created for Bash");
}

#[tokio::test]
async fn bash_timeout_error_names_the_budget() {
    let dir = tempfile::tempdir().unwrap();
    let shell_id = shell::catalog(None)
        .effective
        .expect("test platform must have a command shell")
        .id;
    let dialect = shell::dialect_for_id(&shell_id).unwrap_or("posix");
    let command = match dialect {
        "powershell" => "Start-Sleep -Seconds 5",
        "cmd" => "ping -n 6 127.0.0.1 >NUL",
        _ => "sleep 5",
    };
    let result = execute_tool_with_options(
        Some(dir.path()),
        None,
        "Bash",
        &serde_json::json!({ "command": command }),
        Some(1_000),
        Some(BashExecutionOptions {
            session_id: "timeout-session".into(),
            tool_call_id: "timeout-call".into(),
            command_shell_id: shell_id,
            timeout_ms: Some(1_000),
            cancellation: None,
            output_tx: None,
            extra_env: Vec::new(),
            run_in_background: false,
            app_state: None,
        }),
    )
    .await;
    assert!(!result.ok, "expected a timeout, got: {:?}", result.content);
    assert_eq!(result.is_error, Some(true));
    assert_eq!(result.error_code.as_deref(), Some("TOOL_TIMEOUT"));
    let message = result.content["error"].as_str().unwrap_or_default();
    assert!(
        message.contains("1000ms"),
        "timeout message names the budget: {message:?}"
    );
    assert!(
        message.contains("timeoutMs"),
        "timeout message says how to extend the budget: {message:?}"
    );
}

#[cfg(windows)]
#[tokio::test]
async fn bash_scratch_dir_env_is_posix_formatted_for_git_bash() {
    if shell::resolve_shell(shell::GIT_BASH_ID).is_err() {
        eprintln!("git-bash is not installed; skipping the posix scratch env test");
        return;
    }
    let ws = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let scratch = data.path().join("scratch").join("session-dialect");
    std::fs::create_dir_all(&scratch).unwrap();
    let result = execute_tool_with_options(
        Some(ws.path()),
        Some(&scratch),
        "Bash",
        &serde_json::json!({ "command": "printf %s \"$PI_SCRATCH_DIR\"" }),
        Some(15_000),
        Some(BashExecutionOptions {
            session_id: "dialect-session".into(),
            tool_call_id: "dialect-call".into(),
            command_shell_id: shell::GIT_BASH_ID.into(),
            timeout_ms: Some(15_000),
            cancellation: None,
            output_tx: None,
            extra_env: Vec::new(),
            run_in_background: false,
            app_state: None,
        }),
    )
    .await;
    assert!(result.ok, "bash failed: {:?}", result.content);
    let stdout = result.content["stdout"].as_str().unwrap_or_default();
    let expected = scratch.to_str().unwrap().replace('\\', "/");
    assert_eq!(
        stdout, expected,
        "PI_SCRATCH_DIR must be a path the posix shell can use directly"
    );
}

#[tokio::test]
async fn bash_output_accumulator_is_bounded_and_reports_omissions() {
    let dir = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let command = "[Console]::Out.Write(('x' * 600000) -join '')";
    #[cfg(not(windows))]
    let command = "head -c 600000 /dev/zero | tr '\\0' 'x'";
    let shell_id = shell::catalog(None)
        .effective
        .expect("test platform must have a command shell")
        .id;
    let result = execute_tool_with_options(
        Some(dir.path()),
        None,
        "Bash",
        &serde_json::json!({ "command": command }),
        Some(15_000),
        Some(BashExecutionOptions {
            session_id: "bounded-session".into(),
            tool_call_id: "bounded-call".into(),
            command_shell_id: shell_id,
            timeout_ms: Some(15_000),
            cancellation: None,
            output_tx: None,
            extra_env: Vec::new(),
            run_in_background: false,
            app_state: None,
        }),
    )
    .await;
    assert!(result.ok, "bounded output failed: {:?}", result.content);
    assert_eq!(result.content["truncated"], true);
    let stdout = result.content["stdout"].as_str().unwrap_or_default();
    // Capture and model-preview limits share one marker, including the
    // bytes omitted when the rolling buffer reached its ceiling.
    assert!(stdout.contains("from the end"));
    assert!(
        stdout.contains("[truncated:"),
        "marker present: {:?}",
        &stdout[..stdout.len().min(200)]
    );
    assert!(
        stdout.len() < BUDGET_SHELL.max_bytes + 512,
        "budget bounds what the model sees, got {} bytes",
        stdout.len()
    );
}

#[test]
fn output_notifications_have_a_per_call_cap() {
    let (tx, rx) = mpsc::unbounded_channel();
    let options = BashExecutionOptions {
        session_id: "notification-session".into(),
        tool_call_id: "notification-call".into(),
        command_shell_id: shell::default_shell_id().into(),
        timeout_ms: None,
        cancellation: None,
        output_tx: Some(tx),
        extra_env: Vec::new(),
        run_in_background: false,
        app_state: None,
    };
    let mut notifier = OutputNotifier::new(&options);
    for _ in 0..(MAX_OUTPUT_NOTIFICATIONS + 100) {
        notifier.push(
            OutputStream::Stdout,
            "x".repeat(OUTPUT_NOTIFICATION_MAX_CHUNK_BYTES),
        );
    }
    notifier.finish();
    assert!(rx.len() <= MAX_OUTPUT_NOTIFICATIONS);
}

#[cfg(windows)]
#[tokio::test]
async fn powershell_preserves_utf8_errors_quotes_cwd_and_native_exit_codes() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("cwd with spaces");
    std::fs::create_dir_all(&workspace).unwrap();
    let options = || BashExecutionOptions {
        session_id: "powershell-session".into(),
        tool_call_id: "powershell-call".into(),
        command_shell_id: shell::WINDOWS_POWERSHELL_ID.into(),
        timeout_ms: Some(5_000),
        cancellation: None,
        output_tx: None,
        extra_env: Vec::new(),
        run_in_background: false,
        app_state: None,
    };

    let output = execute_tool_with_options(
            Some(&workspace),
            None,
            "Bash",
            &serde_json::json!({
                "command": "[Console]::Out.Write('stdout π \"quoted\" & <meta>'); [Console]::Error.Write('stderr π \"quoted\" & <meta>')"
            }),
            Some(5_000),
            Some(options()),
        )
        .await;
    assert!(output.ok, "PowerShell output failed: {:?}", output.content);
    assert!(output.content["stdout"]
        .as_str()
        .unwrap()
        .contains("stdout π"));
    assert!(output.content["stderr"]
        .as_str()
        .unwrap()
        .contains("stderr π"));
    assert!(output.content["stdout"]
        .as_str()
        .unwrap()
        .contains("<meta>"));

    let cwd = execute_tool_with_options(
        Some(&workspace),
        None,
        "Bash",
        &serde_json::json!({ "command": "[Console]::Out.Write((Get-Location).Path)" }),
        Some(5_000),
        Some(options()),
    )
    .await;
    assert!(cwd.ok, "PowerShell cwd failed: {:?}", cwd.content);
    let cwd_stdout = cwd.content["stdout"].as_str().unwrap_or_default();
    let normalize_windows_path = |path: &str| path.trim().replace("\\\\?\\", "").replace('/', "\\");
    assert!(
        normalize_windows_path(cwd_stdout).ends_with("\\cwd with spaces"),
        "cwd stdout={cwd_stdout:?}, expected suffix for {:?}",
        workspace
    );

    let error = execute_tool_with_options(
        Some(&workspace),
        None,
        "Bash",
        &serde_json::json!({
            "command": "Get-Item -LiteralPath 'missing file for pi desktop'"
        }),
        Some(5_000),
        Some(options()),
    )
    .await;
    assert_eq!(error.content["exitCode"], 1);
    let stderr = error.content["stderr"].as_str().unwrap_or_default();
    assert!(
        stderr.contains("missing file for pi desktop"),
        "PowerShell error text was {stderr:?}"
    );
    assert!(!stderr.contains("CLIXML"));
    assert!(!stderr.contains("<Objs"));

    let native = execute_tool_with_options(
        Some(&workspace),
        None,
        "Bash",
        &serde_json::json!({ "command": "cmd /c exit 7" }),
        Some(5_000),
        Some(options()),
    )
    .await;
    assert_eq!(native.content["exitCode"], 7);
}

#[cfg(windows)]
async fn run_windows_powershell(workspace: &Path, command: &str) -> ToolsExecuteResult {
    let options = BashExecutionOptions {
        session_id: "powershell-output-session".into(),
        tool_call_id: "powershell-output-call".into(),
        command_shell_id: shell::WINDOWS_POWERSHELL_ID.into(),
        timeout_ms: Some(30_000),
        cancellation: None,
        output_tx: None,
        extra_env: Vec::new(),
        run_in_background: false,
        app_state: None,
    };
    execute_tool_with_options(
        Some(workspace),
        None,
        "Bash",
        &serde_json::json!({ "command": command }),
        Some(30_000),
        Some(options),
    )
    .await
}

#[cfg(windows)]
#[tokio::test]
async fn powershell_formats_pipeline_objects_like_the_console() {
    // Cmdlets return objects. The agent must read them the way a console
    // shows them, not as the bare type names that string conversion gives.
    let workspace = tempfile::tempdir().unwrap();
    let output = run_windows_powershell(
        workspace.path(),
        "[pscustomobject]@{ PiName = 'alpha'; PiSize = 42 } | Format-Table; \
             @{ piKey = 'piValue' }; 1, 2, 3 | Measure-Object -Sum",
    )
    .await;
    assert!(output.ok, "PowerShell output failed: {:?}", output.content);
    let stdout = output.content["stdout"].as_str().unwrap_or_default();
    let has_line = |predicate: &dyn Fn(&str) -> bool| stdout.lines().any(predicate);
    assert!(
        has_line(&|line| line.contains("alpha") && line.contains("42")),
        "Format-Table row missing: {stdout:?}"
    );
    assert!(
        has_line(&|line| line.contains("piKey") && line.contains("piValue")),
        "hashtable entry missing: {stdout:?}"
    );
    assert!(
        has_line(&|line| line.starts_with("Sum") && line.trim_end().ends_with(": 6")),
        "Measure-Object sum missing: {stdout:?}"
    );
    for type_name in [
        "Microsoft.PowerShell.Commands.Internal.Format",
        "System.Collections.Hashtable",
        "GenericMeasureInfo",
    ] {
        assert!(
            !stdout.contains(type_name),
            "{type_name} replaced real output: {stdout:?}"
        );
    }
}

#[cfg(windows)]
#[tokio::test]
async fn powershell_native_stderr_keeps_the_native_exit_code() {
    // Git, cargo, npm and most build tools write progress to stderr. That
    // text stays on stderr, but only the command's own exit code decides
    // whether it failed.
    let workspace = tempfile::tempdir().unwrap();
    let progress = run_windows_powershell(
        workspace.path(),
        "cmd /c \"(echo first progress line 1>&2) & (echo second progress line 1>&2)\"",
    )
    .await;
    assert!(
        progress.ok,
        "successful command failed: {:?}",
        progress.content
    );
    assert_eq!(progress.content["exitCode"], 0);
    let stderr = progress.content["stderr"].as_str().unwrap_or_default();
    assert!(
        stderr.contains("first progress line") && stderr.contains("second progress line"),
        "stderr was {stderr:?}"
    );

    let failure = run_windows_powershell(
        workspace.path(),
        "cmd /c \"echo native failure 1>&2 & exit 3\"",
    )
    .await;
    assert_eq!(failure.content["exitCode"], 3, "{:?}", failure.content);
    assert!(failure.content["stderr"]
        .as_str()
        .unwrap_or_default()
        .contains("native failure"));
}
#[tokio::test]
async fn edit_move_to_self_preserves_source_bytes() {
    let dir = tempfile::tempdir().unwrap();
    // macOS temp roots may spell /private/var as /var. Use the same
    // canonical spelling for the workspace and its absolute destination.
    let root = crate::workspace::simple_canonicalize(dir.path()).unwrap();
    let target = root.join("source.txt");
    let input = b"original\r\n";
    std::fs::write(&target, input).unwrap();
    let mut destinations = vec![
        "source.txt".to_string(),
        "./source.txt".to_string(),
        "sub/../source.txt".to_string(),
        target.to_string_lossy().into_owned(),
    ];
    // Probe this directory rather than assuming case sensitivity by OS.
    if root.join("SOURCE.TXT").try_exists().unwrap() {
        destinations.push("SOURCE.TXT".to_string());
    }
    let mut failures = Vec::new();
    for dest in destinations {
        std::fs::write(&target, input).unwrap();
        let read = execute_tool(
            Some(&root),
            None,
            "Read",
            &json!({"path": "source.txt"}),
            5_000,
        )
        .await;
        assert!(read.ok, "Read failed: {:?}", read.content);
        // A mixed call must reject the move before even the PUT bytes land.
        let result = execute_tool(
            Some(&root),
            None,
            "Edit",
            &json!({"path": "source.txt", "tag": read.content["tag"],
                    "ops": format!("PUT 1.=1:\n+changed\nMV \"{dest}\"\n")}),
            5_000,
        )
        .await;
        if result.ok || result.error_code.as_deref() != Some("EDIT_NO_CHANGE") {
            failures.push(format!("{dest}: expected EDIT_NO_CHANGE, got {result:?}"));
        }
        if std::fs::read(&target).ok().as_deref() != Some(input.as_slice()) {
            failures.push(format!("{dest}: source bytes changed or file disappeared"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[tokio::test]
async fn edit_move_through_directory_link_preserves_source_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let real = dir.path().join("real");
    let alias = dir.path().join("alias");
    std::fs::create_dir(&real).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&real, &alias).unwrap();
    #[cfg(windows)]
    {
        // Junctions exercise real filesystem aliases without symlink privilege.
        let output = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&alias)
            .arg(&real)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "junction creation failed: {output:?}"
        );
    }
    let target = real.join("source.txt");
    std::fs::write(&target, b"original\n").unwrap();
    let read = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &json!({"path": "real/source.txt"}),
        5_000,
    )
    .await;
    assert!(read.ok, "Read failed: {:?}", read.content);
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &json!({"path": "real/source.txt", "tag": read.content["tag"],
                "ops": "MV alias/source.txt\n"}),
        5_000,
    )
    .await;
    assert!(
        !result.ok,
        "Move through alias succeeded: {:?}",
        result.content
    );
    assert_eq!(result.error_code.as_deref(), Some("EDIT_NO_CHANGE"));
    assert_eq!(std::fs::read(&target).unwrap(), b"original\n");
    #[cfg(windows)]
    std::fs::remove_dir(&alias).unwrap();
}

#[tokio::test]
async fn edit_move_to_different_path_applies_edits_and_removes_source() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("source.txt");
    std::fs::write(&target, b"original\r\n").unwrap();
    let read = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &json!({"path": "source.txt"}),
        5_000,
    )
    .await;
    assert!(read.ok, "Read failed: {:?}", read.content);
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &json!({"path": "source.txt", "tag": read.content["tag"],
                "ops": "PUT 1.=1:\n+changed\nMV nested/destination.txt\n"}),
        5_000,
    )
    .await;
    assert!(result.ok, "Move failed: {:?}", result.content);
    assert!(!target.exists());
    assert_eq!(
        std::fs::read(dir.path().join("nested/destination.txt")).unwrap(),
        b"changed\r\n"
    );
    assert_eq!(result.content["movedFrom"], "source.txt");
    assert_eq!(result.content["tag"].as_str().unwrap().len(), 4);
}

#[tokio::test]
async fn edit_preserves_crlf_line_endings() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("crlf.txt");
    std::fs::write(&target, "line one\r\nline two\r\nline three\r\n").unwrap();

    let read = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "crlf.txt" }),
        5_000,
    )
    .await;
    assert!(read.ok, "Read failed: {:?}", read.content);
    let tag = read.content["tag"].as_str().unwrap();

    let result = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "crlf.txt",
            "tag": tag,
            "ops": "PUT 2.=2:\n+line TWO replaced\n"
        }),
        5_000,
    )
    .await;
    assert!(result.ok, "Edit failed on CRLF file: {:?}", result.content);
    assert_eq!(result.content["tag"].as_str().unwrap().len(), 4);

    let written = std::fs::read_to_string(&target).unwrap();
    assert_eq!(written, "line one\r\nline TWO replaced\r\nline three\r\n");
}

#[tokio::test]
async fn edit_accepts_legacy_old_string_new_string_shape() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("legacy.txt");
    std::fs::write(&target, "fn main() {\n    println!(\"hello\");\n}\n").unwrap();

    // Model sends old_string and new_string without tag or ops
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "legacy.txt",
            "old_string": "    println!(\"hello\");",
            "new_string": "    println!(\"world\");"
        }),
        5_000,
    )
    .await;
    assert!(
        result.ok,
        "Edit with legacy shape should succeed: {:?}",
        result.content
    );
    assert_eq!(result.content["tag"].as_str().unwrap().len(), 4);

    let written = std::fs::read_to_string(&target).unwrap();
    assert_eq!(written, "fn main() {\n    println!(\"world\");\n}\n");

    // Fails cleanly when old_string is not found
    let not_found = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "legacy.txt",
            "old_string": "non_existent_text",
            "new_string": "replacement"
        }),
        5_000,
    )
    .await;
    assert!(!not_found.ok);
    assert_eq!(
        not_found.error_code.as_deref(),
        Some("EDIT_LEGACY_MATCH_FAILED")
    );
}

#[tokio::test]
async fn edit_legacy_replacement_preserves_unmatched_bytes() {
    let cases = [
        (
            "1: partial-line suffix match keeps prefix",
            "let x = foo;\nnext\n",
            "= foo;",
            "= bar;",
            "let x = bar;\nnext\n",
        ),
        (
            "2: partial-line prefix match keeps trailing comment",
            "value = 1; // keep me\n",
            "value = 1;",
            "value = 2;",
            "value = 2; // keep me\n",
        ),
        (
            "3: mid-line match keeps both sides",
            "call(alpha, beta);\n",
            "alpha",
            "gamma",
            "call(gamma, beta);\n",
        ),
        (
            "4: multi-line match keeps both partial boundary lines",
            "fn a() { one();\n    two(); } // end\n",
            "one();\n    two();",
            "uno();",
            "fn a() { uno(); } // end\n",
        ),
        (
            "5: multi-line replacement keeps partial-match boundaries",
            "let x = foo;\n",
            "foo",
            "bar(\n    1,\n)",
            "let x = bar(\n    1,\n);\n",
        ),
        (
            "6: empty replacement removes only matched text",
            "keep remove keep\nz\n",
            " remove",
            "",
            "keep keep\nz\n",
        ),
        (
            "7: whole-line deletion including newline leaves no blank line",
            "a\nfoo\nb\n",
            "foo\n",
            "",
            "a\nb\n",
        ),
        (
            "8: partial match preserves CRLF and unmatched text",
            "let x = foo;\r\nnext\r\n",
            "= foo;",
            "= bar;",
            "let x = bar;\r\nnext\r\n",
        ),
        (
            "9: whole-line multi-line replacement stays compatible",
            "a\nb\nc\nd\n",
            "b\nc",
            "B\nC",
            "a\nB\nC\nd\n",
        ),
        (
            "10: pure insertion after a whole line",
            "a\nc\n",
            "a\n",
            "a\nb\n",
            "a\nb\nc\n",
        ),
        (
            "11: joining two lines preserves unmatched text",
            "ab\ncd\n",
            "b\nc",
            "b c",
            "ab cd\n",
        ),
    ];
    let mut failures = Vec::new();
    for (label, input, old_string, new_string, expected) in cases {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("legacy.txt");
        std::fs::write(&target, input).unwrap();

        let result = execute_tool(
            Some(dir.path()),
            None,
            "Edit",
            &serde_json::json!({
                "path": "legacy.txt",
                "old_string": old_string,
                "new_string": new_string
            }),
            5_000,
        )
        .await;
        // Collect every failed check so one regression cannot hide another case.
        if !result.ok {
            failures.push(format!(
                "{label}: Edit should succeed: {:?}",
                result.content
            ));
        }
        if result.content["tag"]
            .as_str()
            .map(|tag| tag.chars().count())
            != Some(4)
        {
            failures.push(format!(
                "{label}: expected a 4-character tag, got {:?}",
                result.content["tag"]
            ));
        }
        match std::fs::read(&target) {
            Ok(written) if written == expected.as_bytes() => {}
            Ok(written) => failures.push(format!(
                "{label}: file bytes differ: expected {expected:?}, got {:?}",
                String::from_utf8_lossy(&written)
            )),
            Err(error) => failures.push(format!("{label}: could not read edited file: {error}")),
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[tokio::test]
async fn edit_legacy_identical_replacement_leaves_file_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("legacy.txt");
    let input = "keep foo keep\n";
    std::fs::write(&target, input).unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &json!({"path": "legacy.txt", "old_string": "foo", "new_string": "foo"}),
        5_000,
    )
    .await;
    assert!(!result.ok);
    assert_eq!(result.error_code.as_deref(), Some("EDIT_NO_CHANGE"));
    assert_eq!(std::fs::read(&target).unwrap(), input.as_bytes());
}

#[tokio::test]
async fn edit_legacy_terminal_newline_only_change_reports_no_change() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("legacy.txt");
    let input = "keep\n";
    std::fs::write(&target, input).unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &json!({"path": "legacy.txt", "old_string": "\n", "new_string": ""}),
        5_000,
    )
    .await;
    assert!(!result.ok);
    assert_eq!(result.error_code.as_deref(), Some("EDIT_NO_CHANGE"));
    assert_eq!(std::fs::read(&target).unwrap(), input.as_bytes());
}

#[tokio::test]
async fn read_missing_file_reports_file_not_found() {
    let dir = tempfile::tempdir().unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &serde_json::json!({ "path": "no-such-file.txt" }),
        5_000,
    )
    .await;
    assert!(!result.ok, "read of missing file must fail");
    assert_eq!(result.error_code.as_deref(), Some("FILE_NOT_FOUND"));
    // execute_tool_with_path_access serializes tool errors under content["error"]
    let msg = result.content["error"].as_str().unwrap_or_default();
    assert!(
        msg.contains("no-such-file.txt"),
        "diagnostic should name the path: {msg}"
    );
}

#[tokio::test]
async fn write_creates_missing_parent_directories() {
    // Write intentionally creates missing parent dirs (create_dir_all),
    // so a missing parent is not FILE_NOT_FOUND.
    let dir = tempfile::tempdir().unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Write",
        &serde_json::json!({ "path": "no/such/dir/file.txt", "content": "x" }),
        5_000,
    )
    .await;
    assert!(
        result.ok,
        "write under missing parent should create dirs: {:?}",
        result.content
    );
    assert!(dir.path().join("no/such/dir/file.txt").is_file());
}

#[tokio::test]
async fn edit_missing_file_reports_file_not_found() {
    let dir = tempfile::tempdir().unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Edit",
        &serde_json::json!({
            "path": "no-such-file.txt",
            "tag": "abcd",
            "ops": "..."
        }),
        5_000,
    )
    .await;
    assert!(!result.ok, "edit of missing file must fail");
    assert_eq!(result.error_code.as_deref(), Some("FILE_NOT_FOUND"));
    let msg = result.content["error"].as_str().unwrap_or_default();
    assert!(
        msg.contains("no-such-file.txt"),
        "diagnostic should name the path: {msg}"
    );
}
