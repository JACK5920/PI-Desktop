use anyhow::{anyhow, Result};
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::File;
use std::future::pending;
use std::io::{self, BufRead, BufReader, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(not(test))]
use tokio::io::AsyncWriteExt;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, watch};

use crate::workspace::{
    resolve_tool_path_with_external, simple_canonicalize, ContainedRoots, ToolRoot,
};

mod bash_capture;
#[cfg(test)]
mod file_lease_tests;
use bash_capture::CapturedOutput;
mod grep_rg;
pub mod hashline;
pub mod ignore_rules;
mod image_dimensions;
pub mod shell;
#[cfg(windows)]
mod windows_process_tree;

pub use hashline::{HashlineContext, HashlineStore};

/// Ceiling on what the streaming capture retains per stream.
///
/// This is the *capture* bound, and it is deliberately larger than the
/// per-result budgets (`BUDGET_SHELL` and friends). The retained copy is what
/// spills to scratch, so capping capture at the result budget would leave the
/// spill file no fuller than the excerpt it exists to back. Bytes do the real
/// bounding here; the line ceiling is only a backstop against pathological
/// line counts, which is why it sits well above `BUDGET_SHELL.max_lines`.
pub const CAPTURE_MAX_BYTES: usize = SPILL_MAX_BYTES;
pub const CAPTURE_MAX_LINES: usize = 200_000;
pub const MAX_TIMEOUT_MS: u64 = 2_147_483_647;
pub const MIN_BASH_TIMEOUT_MS: u64 = 1_000;
pub const MAX_BASH_TIMEOUT_MS: u64 = 21_600_000;
pub const DEFAULT_BASH_TIMEOUT_MS: u64 = 60_000;
pub const INTERNAL_TOOL_RUNNER_FLAG: &str = "--internal-tool-runner";
// Windows inherits the parent process' Job Object unless the child is created
// with CREATE_BREAKAWAY_FROM_JOB. The hidden runner is immediately assigned to
// its own kill-on-close job, so leaving an outer launcher job keeps that job
// from becoming the runner's termination scope. The flag is only legal when the
// job the host is in grants JOB_OBJECT_LIMIT_BREAKAWAY_OK: `CreateProcess` fails
// the whole call with ERROR_ACCESS_DENIED otherwise.
#[cfg(any(windows, test))]
const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(any(windows, test))]
const WINDOWS_CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

#[cfg(any(windows, test))]
const fn windows_tool_runner_creation_flags(breakaway_allowed: bool) -> u32 {
    if breakaway_allowed {
        WINDOWS_CREATE_NO_WINDOW | WINDOWS_CREATE_BREAKAWAY_FROM_JOB
    } else {
        WINDOWS_CREATE_NO_WINDOW
    }
}

/// Whether the Job Object that contains this process grants breakaway.
///
/// Only the immediate job decides this; an ancestor in a nested chain that
/// withholds the grant leaves the child in that ancestor instead of failing the
/// call. A host that is not in a job never needs the flag, and one whose limits
/// cannot be read is treated as refusing it, because the host-owned job contains
/// the runner either way.
#[cfg(windows)]
fn windows_breakaway_allowed() -> bool {
    use windows_sys::Win32::System::JobObjects::{
        IsProcessInJob, JobObjectBasicLimitInformation, QueryInformationJobObject,
        JOBOBJECT_BASIC_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    let mut in_job = 0;
    if unsafe { IsProcessInJob(GetCurrentProcess(), std::ptr::null_mut(), &mut in_job) } == 0
        || in_job == 0
    {
        return false;
    }
    let mut limits = JOBOBJECT_BASIC_LIMIT_INFORMATION::default();
    let mut returned = 0u32;
    let queried = unsafe {
        QueryInformationJobObject(
            std::ptr::null_mut(),
            JobObjectBasicLimitInformation,
            (&mut limits as *mut JOBOBJECT_BASIC_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>() as u32,
            &mut returned,
        )
    };
    queried != 0 && limits.LimitFlags & JOB_OBJECT_LIMIT_BREAKAWAY_OK != 0
}

const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_millis(750);
const PROCESS_TERMINATION_TIMEOUT: Duration = Duration::from_millis(2_000);
const OUTPUT_CHANNEL_CAPACITY: usize = 64;
const OUTPUT_NOTIFICATION_INTERVAL: Duration = Duration::from_millis(100);
const OUTPUT_NOTIFICATION_MAX_CHUNK_BYTES: usize = 16 * 1024;
const MAX_OUTPUT_NOTIFICATIONS: usize = 1024;
const RUNNER_CONFIG_MAX_BYTES: usize = 64 * 1024;
const RUNNER_SPAWN_BACKOFFS_MS: [u64; 3] = [50, 100, 250];
const INTERNAL_RUNNER_ERROR_PREFIX: &str = "PI_DESKTOP_RUNNER_ERROR\t";

#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

#[cfg(windows)]
#[derive(Debug, Default)]
pub(crate) struct ProcessOwnership {
    job: Option<HANDLE>,
}
#[cfg(not(windows))]
#[derive(Debug, Default)]
pub(crate) struct ProcessOwnership;

impl ProcessOwnership {
    #[cfg(windows)]
    fn assign(child: &tokio::process::Child) -> Result<Self, String> {
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err("CreateJobObjectW failed for the shell runner".into());
        }

        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) != 0
        };
        if !configured {
            unsafe {
                CloseHandle(job);
            }
            return Err("SetInformationJobObject failed for the shell runner".into());
        }
        let Some(handle) = child.raw_handle() else {
            unsafe {
                CloseHandle(job);
            }
            return Err("shell runner has no process handle".into());
        };
        if unsafe { AssignProcessToJobObject(job, handle) == 0 } {
            unsafe {
                CloseHandle(job);
            }
            return Err("AssignProcessToJobObject failed for the shell runner".into());
        }
        Ok(Self { job: Some(job) })
    }

    #[cfg(unix)]
    fn assign(child: &tokio::process::Child) -> Result<Self, String> {
        let Some(pid) = child.id() else {
            return Err("shell runner has no process ID".into());
        };
        let process_group = unsafe { libc::getpgid(pid as libc::pid_t) };
        if process_group < 0 {
            return Err(format!(
                "getpgid failed for the shell runner: {}",
                io::Error::last_os_error()
            ));
        }
        if process_group != pid as libc::pid_t {
            return Err("shell runner was not placed in its own process group".into());
        }
        Ok(Self)
    }

    #[cfg(all(not(windows), not(unix)))]
    fn assign(_child: &tokio::process::Child) -> Result<Self, String> {
        Err("shell runner process-group ownership is unsupported on this platform".into())
    }

    #[cfg(windows)]
    fn terminate(&self, pid: u32) -> Result<(), String> {
        let Some(job) = self.job else {
            return Err("shell runner process ownership is unavailable".into());
        };
        let mut job_error = if unsafe { TerminateJobObject(job, 1) == 0 } {
            Some("TerminateJobObject failed for the shell runner".to_string())
        } else {
            None
        };
        // When a shell is spawned on Windows, child processes created by the
        // shell (and their descendants) might escape the Job Object if they
        // were spawned before or concurrently with AssignProcessToJobObject.
        // To guarantee clean termination of the entire tree, take a snapshot of
        // processes and explicitly terminate any descendants of `pid`.
        let tree_error = if pid != 0 {
            terminate_windows_process_tree(pid).err()
        } else {
            None
        };

        if let Some(err) = job_error.take().or(tree_error) {
            Err(err)
        } else {
            Ok(())
        }
    }

    #[cfg(unix)]
    fn terminate(&self, pid: u32) -> Result<(), String> {
        if pid == 0 {
            return Err("shell runner has no process group".into());
        }
        let result = unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ESRCH) {
            Ok(())
        } else {
            Err(format!("killpg failed for the shell runner: {error}"))
        }
    }

    #[cfg(all(not(windows), not(unix)))]
    fn terminate(&self, _pid: u32) -> Result<(), String> {
        Err("shell runner process-tree ownership is unsupported on this platform".into())
    }

    #[cfg(windows)]
    fn close_now(&mut self) {
        if let Some(job) = self.job.take() {
            unsafe {
                CloseHandle(job);
            }
        }
    }

    #[cfg(not(windows))]
    fn close_now(&mut self) {}

    pub(crate) fn terminate_fail_closed(&mut self, pid: u32) -> Result<(), String> {
        match self.terminate(pid) {
            Ok(()) => Ok(()),
            Err(error) => {
                // On Windows closing a configured kill-on-close job is the
                // final containment mechanism if an explicit termination call
                // fails. Unix has no ownership handle to close.
                self.close_now();
                Err(error)
            }
        }
    }
}
#[cfg(windows)]
// Windows kernel handles are process-wide and safe to move between Tokio
// worker threads; the ownership wrapper closes exactly one job handle.
unsafe impl Send for ProcessOwnership {}

#[cfg(windows)]
unsafe impl Sync for ProcessOwnership {}

#[cfg(windows)]
impl Drop for ProcessOwnership {
    fn drop(&mut self) {
        self.close_now();
    }
}

#[cfg(windows)]
fn terminate_windows_process_tree(root_pid: u32) -> Result<(), String> {
    windows_process_tree::terminate_tree(root_pid)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ToolRunnerStartConfig {
    pub(crate) program: PathBuf,
    pub(crate) args: Vec<String>,
    pub(crate) workspace: PathBuf,
    #[serde(default)]
    pub(crate) scratch_dir: Option<PathBuf>,
    #[serde(default)]
    pub(crate) env_path: Option<String>,
    /// Session-scoped variables such as `PI_PORT` for an isolated worktree
    /// (ADR 0329). Empty for every other call.
    #[serde(default)]
    pub(crate) extra_env: Vec<(String, String)>,
}

fn path_has_nul(path: &Path) -> bool {
    path.to_string_lossy().contains('\0')
}

fn validate_runner_config(config: &ToolRunnerStartConfig) -> Result<(), String> {
    if config.program.as_os_str().is_empty() || path_has_nul(&config.program) {
        return Err("runner config has an invalid shell program".into());
    }
    if config.workspace.as_os_str().is_empty() || path_has_nul(&config.workspace) {
        return Err("runner config has an invalid workspace path".into());
    }
    if config.args.iter().any(|argument| argument.contains('\0')) {
        return Err("runner config contains an argument with an embedded NUL".into());
    }
    if config
        .scratch_dir
        .as_deref()
        .is_some_and(|path| path.as_os_str().is_empty() || path_has_nul(path))
    {
        return Err("runner config has an invalid scratch directory".into());
    }
    if config
        .env_path
        .as_deref()
        .is_some_and(|path| path.contains('\0'))
    {
        return Err("runner config contains an environment PATH with an embedded NUL".into());
    }
    Ok(())
}

fn is_transient_spawn_error(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::WouldBlock || matches!(error.raw_os_error(), Some(11) | Some(35))
}

async fn spawn_with_retries(
    command: &mut Command,
) -> Result<tokio::process::Child, (String, String)> {
    let mut last_error = None;
    for (attempt, delay_ms) in RUNNER_SPAWN_BACKOFFS_MS.iter().copied().enumerate() {
        match command.spawn() {
            Ok(child) => return Ok(child),
            Err(error)
                if is_transient_spawn_error(&error)
                    && attempt + 1 < RUNNER_SPAWN_BACKOFFS_MS.len() =>
            {
                last_error = Some(error);
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
            Err(error) => {
                last_error = Some(error);
                break;
            }
        }
    }

    let error = last_error.expect("runner spawn always records an error");
    let code = if is_transient_spawn_error(&error) {
        "PROCESS_RESOURCE_EXHAUSTED"
    } else {
        "TOOL_FAILED"
    };
    Err((code.into(), format!("shell runner spawn failed: {error}")))
}

fn encode_runner_config(config: &ToolRunnerStartConfig) -> Result<Vec<u8>, String> {
    validate_runner_config(config)?;
    let json = serde_json::to_vec(config)
        .map_err(|error| format!("failed to encode shell runner config: {error}"))?;
    if json.is_empty() || json.len() > RUNNER_CONFIG_MAX_BYTES || json.len() > u32::MAX as usize {
        return Err("shell runner config is too large".into());
    }
    let mut frame = Vec::with_capacity(4 + json.len());
    frame.extend_from_slice(&(json.len() as u32).to_le_bytes());
    frame.extend_from_slice(&json);
    Ok(frame)
}

fn decode_runner_config(frame: &[u8]) -> Result<ToolRunnerStartConfig, String> {
    if frame.len() < 4 {
        return Err("shell runner config frame is truncated".into());
    }
    let length = u32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
    if length == 0 || length > RUNNER_CONFIG_MAX_BYTES {
        return Err("shell runner config length is invalid".into());
    }
    let expected = 4usize
        .checked_add(length)
        .ok_or_else(|| "shell runner config length overflowed".to_string())?;
    if frame.len() != expected {
        return Err("shell runner config frame length does not match its payload".into());
    }
    let config: ToolRunnerStartConfig = serde_json::from_slice(&frame[4..])
        .map_err(|error| format!("invalid shell runner config JSON: {error}"))?;
    validate_runner_config(&config)?;
    Ok(config)
}

async fn read_runner_config<R>(reader: &mut R) -> Result<ToolRunnerStartConfig, String>
where
    R: AsyncRead + Unpin,
{
    let mut length_bytes = [0u8; 4];
    reader
        .read_exact(&mut length_bytes)
        .await
        .map_err(|error| format!("failed to read shell runner config length: {error}"))?;
    let length = u32::from_le_bytes(length_bytes) as usize;
    if length == 0 || length > RUNNER_CONFIG_MAX_BYTES {
        return Err("shell runner config length is invalid".into());
    }
    let mut payload = vec![0u8; length];
    reader
        .read_exact(&mut payload)
        .await
        .map_err(|error| format!("failed to read shell runner config payload: {error}"))?;
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&length_bytes);
    frame.extend_from_slice(&payload);
    decode_runner_config(&frame)
}

#[cfg(unix)]
async fn monitor_runner_control_pipe(mut control: tokio::io::Stdin) -> io::Result<()> {
    let mut buffer = [0u8; 1024];
    loop {
        if control.read(&mut buffer).await? == 0 {
            return Ok(());
        }
    }
}

#[cfg(unix)]
fn kill_runner_process_group() -> io::Result<()> {
    let result = unsafe { libc::killpg(0, libc::SIGKILL) };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn runner_exit_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;

        status.signal().map(|signal| 128 + signal).unwrap_or(1)
    }
    #[cfg(not(unix))]
    {
        1
    }
}

/// Entry point for the hidden child mode. It deliberately reads the config
/// before starting the shell, so the host can assign process ownership before
/// any command descendant exists.
pub async fn run_internal_tool_runner() -> Result<i32> {
    let mut control = tokio::io::stdin();
    let config = read_runner_config(&mut control)
        .await
        .map_err(|error| anyhow!(error))?;

    let mut command = Command::new(&config.program);
    command
        .args(&config.args)
        .current_dir(&config.workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    if let Some(scratch_dir) = config.scratch_dir.as_deref() {
        command.env("PI_SCRATCH_DIR", scratch_dir);
    }
    if let Some(path) = config.env_path.as_deref() {
        command.env("PATH", path);
    }
    for (name, value) in &config.extra_env {
        command.env(name, value);
    }
    #[cfg(windows)]
    {
        command.creation_flags(0x0800_0000);
    }

    let mut child = match spawn_with_retries(&mut command).await {
        Ok(child) => child,
        Err((code, message)) if code == "PROCESS_RESOURCE_EXHAUSTED" => {
            eprintln!("{INTERNAL_RUNNER_ERROR_PREFIX}{code}\t{message}");
            return Ok(1);
        }
        Err((code, message)) => return Err(anyhow!("{code}: {message}")),
    };

    #[cfg(unix)]
    {
        let mut monitor = tokio::spawn(monitor_runner_control_pipe(control));
        let status = tokio::select! {
            status = child.wait() => {
                monitor.abort();
                let _ = monitor.await;
                status.map_err(|error| anyhow!("shell runner failed while waiting for shell: {error}"))?
            }
            control_result = &mut monitor => {
                let control_error = match control_result {
                    Ok(Ok(())) => None,
                    Ok(Err(error)) => Some(error),
                    Err(error) => Some(io::Error::other(error)),
                };
                let kill_result = kill_runner_process_group();
                if let Some(error) = control_error {
                    if let Err(kill_error) = kill_result {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        return Err(anyhow!(
                            "shell runner control pipe failed: {error}; process-group kill failed: {kill_error}"
                        ));
                    }
                    let _ = child.wait().await;
                    return Err(anyhow!("shell runner control pipe failed: {error}"));
                }
                if let Err(error) = kill_result {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return Err(anyhow!("shell runner failed to kill its process group: {error}"));
                }
                let _ = child.wait().await;
                return Ok(1);
            }
        };
        Ok(runner_exit_code(status))
    }

    #[cfg(not(unix))]
    {
        let status = child
            .wait()
            .await
            .map_err(|error| anyhow!("shell runner failed while waiting for shell: {error}"))?;
        Ok(runner_exit_code(status))
    }
}
/// Which end of an over-budget payload survives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Head,
    Tail,
}

/// Per-tool output budget (spec 03-runtime/16).
///
/// One shared 256KB cap used to govern every tool, which in practice meant no
/// cap at all: measured sessions averaged 154KB per `Read` and spent 56% of
/// their whole context on read/search results, which then forced compaction
/// and re-searching. Search and read results still get a tighter budget than
/// shell because they are re-fetchable on demand. 48KB was too tight: a 500-line
/// window of ordinary source or a spec table row already overflowed, so almost
/// every Read reported `truncated` and the agent re-searched what it had.
#[derive(Debug, Clone, Copy)]
pub struct OutputBudget {
    pub max_bytes: usize,
    pub max_lines: usize,
    pub direction: Direction,
}

/// Read / Glob / Grep. 128KB fits a 2000-line window of typical source; 4000
/// lines is the explicit ceiling so a default window is not also the max.
pub const BUDGET_SEARCH: OutputBudget = OutputBudget {
    max_bytes: 128 * 1024,
    max_lines: 4000,
    direction: Direction::Head,
};

/// Bash stdout: a command's output is usually the whole point of the call and
/// cannot be re-derived by narrowing a pattern, so it keeps a larger share.
pub const BUDGET_SHELL: OutputBudget = OutputBudget {
    max_bytes: 96 * 1024,
    max_lines: 4000,
    direction: Direction::Head,
};

/// Bash stderr keeps the tail: when a command fails, the actionable message is
/// the last thing it printed. Dropping it to retain 96KB of progress noise is
/// exactly what makes the model retry blindly.
pub const BUDGET_SHELL_ERR: OutputBudget = OutputBudget {
    max_bytes: 96 * 1024,
    max_lines: 4000,
    direction: Direction::Tail,
};

/// Upper bound on a spilled full-output copy. Bounded for two reasons: the
/// buffer is held in host memory before it lands on disk, and a runaway
/// command must not fill the user's disk. 512KB covers the realistic "grep the
/// full log" follow-up.
pub const SPILL_MAX_BYTES: usize = 512 * 1024;

/// Longest single line any tool hands to the model. Minified bundles and
/// sourcemaps are routinely one multi-megabyte line; 2000 chars also clipped
/// ordinary spec tables and JSONL, which then marked the whole Read truncated.
/// 16,384 still clips a minified one-liner while leaving a decision-log row
/// intact. The byte budget still bounds how many such lines a result can hold.
pub const MAX_LINE_CHARS: usize = 16_384;

/// Read window when the caller does not ask for one.
const DEFAULT_READ_LINES: usize = 2000;

/// Grep hits returned when the caller does not ask for a limit.
const GREP_DEFAULT_HEAD_LIMIT: usize = 200;

/// Bound on the file list Grep sorts before scanning, so a pathological tree
/// cannot make the candidate pass itself unbounded.
const GREP_MAX_CANDIDATE_FILES: usize = 20_000;

/// Glob entries returned when the caller does not ask for a limit, and the
/// ceiling it may ask for.
const GLOB_DEFAULT_LIMIT: usize = 100;
const GLOB_MAX_LIMIT: usize = 1000;

/// Internal-only classifier used to enrich a public INVALID_ARGUMENT result
/// with a machine-actionable Glob recovery. It never crosses the RPC boundary.
const READ_PATH_IS_DIRECTORY: &str = "READ_PATH_IS_DIRECTORY";

/// Extensions we refuse to read as text even when the byte sniff is
/// inconclusive (a short archive header can look printable).
const BINARY_EXTENSIONS: &[&str] = &[
    "7z", "a", "bin", "class", "dat", "dll", "doc", "docx", "dylib", "exe", "gz", "ico", "jar",
    "lib", "o", "obj", "odp", "ods", "odt", "pdf", "png", "ppt", "pptx", "pyc", "pyo", "so", "tar",
    "wasm", "war", "webp", "xls", "xlsx", "zip",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsExecuteParams {
    pub session_id: String,
    pub turn_id: Option<String>,
    pub tool_call_id: String,
    pub tool_name: String,
    pub args: Value,
    /// Host-issued source-order binding, not a permission or resource claim.
    #[serde(default)]
    pub file_batch_ticket: Option<String>,
    #[serde(rename = "mode")]
    pub _mode: String,
    #[serde(default)]
    pub declared_risk: Option<String>,
    /// Permission scope of a subagent's tool call (ADR 0089): when present,
    /// the call resolves under this mode instead of the session's effective
    /// permission mode. `inherit` and absent behave identically.
    #[serde(default)]
    pub permission_scope: Option<String>,
    /// Chain id of a Write/Edit subagent with its own worktree (ADR 0329).
    /// host-core resolves it against its registry; an unknown id is ignored.
    #[serde(default)]
    pub delegation_id: Option<String>,
    #[serde(default)]
    pub expected_command_shell_id: Option<String>,
    #[serde(default)]
    pub expected_command_shell_dialect: Option<String>,
    #[serde(default)]
    pub run_in_background: bool,
    pub timeout_ms: Option<u64>,
    /// Action names that may run in Plan or Goal mode (ADR 0211). When
    /// set and non-empty, host-core admits this `plugin_*` tool in
    /// contract modes even though plugins are otherwise Plan-denied; the
    /// plugin-runtime still enforces the per-action restriction at
    /// execute time.
    #[serde(default)]
    pub plan_safe_actions: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsExecuteResult {
    pub tool_call_id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    pub content: Value,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub denied: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_shell_id: Option<String>,
}

fn fits(text: &str, budget: OutputBudget) -> bool {
    text.len() <= budget.max_bytes && text.lines().count() <= budget.max_lines
}

/// Truncate to `budget`, first spilling the fuller copy under `scratch` so the
/// marker can point the model at something it can Grep instead of re-running
/// the command. Best-effort: a failed spill costs the hint, never the result.
fn truncate_with_spill(
    text: &str,
    budget: OutputBudget,
    scratch: Option<&Path>,
    label: &str,
    omission: Option<&str>,
) -> (String, bool) {
    if omission.is_none() && fits(text, budget) {
        return (text.to_string(), false);
    }
    let spilled = spill_output(scratch, label, text);
    (
        truncate_to(text, budget, spilled.as_deref(), omission),
        true,
    )
}

fn truncate_to(
    text: &str,
    budget: OutputBudget,
    spilled: Option<&Path>,
    omission: Option<&str>,
) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let mut end = lines.len();
    let window: &[&str] = match budget.direction {
        Direction::Head => &lines[..lines.len().min(budget.max_lines)],
        Direction::Tail => {
            // Blank trailing lines must not evict the last actionable stderr
            // line from a bounded diagnostic preview.
            end = lines
                .iter()
                .rposition(|line| !line.trim().is_empty())
                .map_or(lines.len(), |index| index + 1);
            &lines[end.saturating_sub(budget.max_lines)..end]
        }
    };

    let mut kept: Vec<&str> = Vec::new();
    let mut bytes = 0_usize;
    let mut single_line_clip = None;
    match budget.direction {
        Direction::Head => {
            for line in window {
                let size = line.len() + usize::from(!kept.is_empty());
                if bytes + size > budget.max_bytes {
                    break;
                }
                kept.push(line);
                bytes += size;
            }
        }
        Direction::Tail => {
            for line in window.iter().rev() {
                let size = line.len() + usize::from(!kept.is_empty());
                if bytes + size > budget.max_bytes {
                    break;
                }
                kept.push(line);
                bytes += size;
            }
            kept.reverse();
        }
    }

    // A single line longer than the entire budget (minified bundle, `tr`-style
    // one-shot output) fits no complete line, and returning nothing at all
    // would be worse than returning a prefix or suffix of it.
    if kept.is_empty() {
        if let Some(line) = match budget.direction {
            Direction::Head => window.first(),
            Direction::Tail => window.last(),
        } {
            let clipped = match budget.direction {
                Direction::Head => clip_head(line, budget.max_bytes),
                Direction::Tail => clip_tail(line, budget.max_bytes),
            };
            single_line_clip = Some(clipped.len());
            kept.push(clipped);
        }
    }

    let copy = if omission.is_some() {
        "Partial"
    } else {
        "Full"
    };
    let hint = match spilled {
        Some(path) => format!(
            " {copy} output saved to {} — Grep it, or Read it with offset/limit.",
            path.display(),
        ),
        None => " Narrow the request to see more.".to_string(),
    };
    let hint = match omission {
        Some(note) => format!(" {note}{hint}"),
        None => hint,
    };
    let marker = match single_line_clip {
        Some(bytes) => format!(
            "[truncated: no complete line fits the {}KB limit; kept {} bytes of a single {}-byte line.{}]",
            budget.max_bytes / 1024,
            bytes,
            match budget.direction {
                Direction::Head => window.first(),
                Direction::Tail => window.last(),
            }
            .map(|line| line.len())
            .unwrap_or(0),
            hint
        ),
        None => {
            let count = kept.len();
            let range = match budget.direction {
                Direction::Head => format!("the first {count}"),
                Direction::Tail if end == lines.len() => format!("the last {count}"),
                Direction::Tail if count == 1 => format!("line {end}"),
                Direction::Tail => format!("lines {}-{end}", end - count + 1),
            };
            format!(
                "[truncated: kept {range} of {} lines; limit {} lines / {}KB.{}]",
                lines.len(),
                budget.max_lines,
                budget.max_bytes / 1024,
                hint
            )
        }
    };

    let body = kept.join("\n");
    match budget.direction {
        Direction::Head => format!("{body}\n\n{marker}"),
        Direction::Tail => format!("{marker}\n\n{body}"),
    }
}

fn clip_head(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn clip_tail(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

/// Monotonic within the process; the timestamp covers restarts, and the path is
/// already namespaced per session by the scratch dir.
static SPILL_SEQ: AtomicU64 = AtomicU64::new(0);

fn spill_output(scratch: Option<&Path>, label: &str, text: &str) -> Option<PathBuf> {
    // Created here rather than up front in execute_tool: a session whose
    // commands all stayed under budget should not get an empty directory.
    let dir = scratch?.join("tool-output");
    std::fs::create_dir_all(&dir).ok()?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis())
        .unwrap_or(0);
    let seq = SPILL_SEQ.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!("{label}-{stamp}-{seq}.log"));
    match std::fs::write(&path, text) {
        Ok(()) => Some(path),
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "tool output spill failed");
            None
        }
    }
}

pub struct BashExecutionOptions {
    pub session_id: String,
    pub tool_call_id: String,
    pub command_shell_id: String,
    pub timeout_ms: Option<u64>,
    pub cancellation: Option<watch::Receiver<bool>>,
    pub output_tx: Option<mpsc::UnboundedSender<String>>,
    /// Extra environment for the command, e.g. `PI_PORT` (ADR 0329).
    pub extra_env: Vec<(String, String)>,
    /// Start as a background task detached from the turn: no timeout, no
    /// abort wiring. The caller owns the registry; see `background_tasks`.
    pub run_in_background: bool,
    /// Host state the background spawn registers into. Present for RPC-driven
    /// calls; `None` for test/`local` constructions that never go background.
    pub app_state: Option<Arc<tokio::sync::Mutex<crate::state::AppState>>>,
}

impl BashExecutionOptions {
    fn local(command_shell_id: String, timeout_ms: Option<u64>) -> Self {
        Self {
            session_id: "local".into(),
            tool_call_id: "local".into(),
            command_shell_id,
            timeout_ms,
            cancellation: None,
            output_tx: None,
            extra_env: Vec::new(),
            run_in_background: false,
            app_state: None,
        }
    }
}

pub struct ToolExecutionOptions<'a> {
    pub timeout_ms: Option<u64>,
    pub bash_options: Option<BashExecutionOptions>,
    pub allow_external_paths: bool,
    pub hashline: Option<HashlineContext<'a>>,
    /// Session visualization directory: a contained root for Read and for
    /// `.html`-only Write/Edit (D671). `None` for remote sessions (contract modes still deny writes).
    pub visualization_root: Option<&'a Path>,
}

pub fn validate_timeout_ms(timeout_ms: Option<u64>) -> Result<(), (String, String)> {
    if let Some(timeout_ms) = timeout_ms {
        if timeout_ms == 0 || timeout_ms > MAX_TIMEOUT_MS {
            return Err((
                "INVALID_ARGUMENT".into(),
                format!("timeoutMs must be positive and no greater than {MAX_TIMEOUT_MS}"),
            ));
        }
    }
    Ok(())
}

fn validate_bash_timeout_ms(timeout_ms: u64) -> Result<(), (String, String)> {
    validate_timeout_ms(Some(timeout_ms))?;
    if !(MIN_BASH_TIMEOUT_MS..=MAX_BASH_TIMEOUT_MS).contains(&timeout_ms) {
        return Err((
            "INVALID_ARGUMENT".into(),
            format!("timeoutMs must be between {MIN_BASH_TIMEOUT_MS} and {MAX_BASH_TIMEOUT_MS}"),
        ));
    }
    Ok(())
}

pub fn effective_timeout_ms(tool_name: &str, timeout_ms: Option<u64>) -> Option<u64> {
    if tool_name == "Bash" {
        Some(timeout_ms.unwrap_or(DEFAULT_BASH_TIMEOUT_MS))
    } else {
        timeout_ms
    }
}

struct ScannedLine {
    text: String,
    /// The line was longer than the cap and got cut.
    clipped: bool,
}

/// Line reader that never materializes more than the per-line cap.
///
/// `read_to_string` (and `BufRead::read_until`) would pull a whole minified
/// bundle or sourcemap into memory just to throw almost all of it away, and
/// that is precisely the file shape the agent hits most often.
struct LineReader<R: BufRead> {
    reader: R,
}

impl LineReader<BufReader<File>> {
    fn open(path: &Path) -> std::io::Result<Self> {
        Ok(Self {
            reader: BufReader::with_capacity(64 * 1024, File::open(path)?),
        })
    }
}

impl<R: BufRead> LineReader<R> {
    /// Peek the buffered head of the stream and decide whether it is binary,
    /// without consuming anything. Cheaper than a second open, and it keeps
    /// Grep from matching lossy garbage inside object files.
    fn looks_binary(&mut self) -> bool {
        let Ok(head) = self.reader.fill_buf() else {
            return false;
        };
        if head.is_empty() {
            return false;
        }
        let sample = &head[..head.len().min(4096)];
        if sample.contains(&0) {
            return true;
        }
        // UTF-8 continuation bytes are >= 0x80, so text in any language stays
        // well under the threshold.
        let non_printable = sample
            .iter()
            .filter(|byte| **byte < 9 || (**byte > 13 && **byte < 32))
            .count();
        non_printable * 10 > sample.len() * 3
    }

    /// Next line with its trailing newline (and CR) stripped, clipped to
    /// `max_chars`. `Ok(None)` marks end of input.
    fn next_line(&mut self, max_chars: usize) -> std::io::Result<Option<ScannedLine>> {
        // Cap the raw read at the widest UTF-8 encoding of the char budget so
        // the char clip below never has to split a multi-byte sequence.
        let max_bytes = max_chars.saturating_mul(4);
        let mut buf: Vec<u8> = Vec::new();
        let mut clipped = false;
        let mut saw_input = false;
        loop {
            let chunk = match self.reader.fill_buf() {
                Ok(chunk) => chunk,
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            };
            if chunk.is_empty() {
                break;
            }
            saw_input = true;
            let newline = chunk.iter().position(|byte| *byte == b'\n');
            let take = newline.unwrap_or(chunk.len());
            let room = max_bytes.saturating_sub(buf.len());
            if take > room {
                buf.extend_from_slice(&chunk[..room]);
                clipped = true;
            } else {
                buf.extend_from_slice(&chunk[..take]);
            }
            self.reader
                .consume(newline.map(|idx| idx + 1).unwrap_or(take));
            if newline.is_some() {
                break;
            }
        }
        if !saw_input {
            return Ok(None);
        }
        if buf.last() == Some(&b'\r') {
            buf.pop();
        }
        let text = String::from_utf8_lossy(&buf).into_owned();
        let (text, char_clipped) = clip_chars(text, max_chars);
        Ok(Some(ScannedLine {
            text,
            clipped: clipped || char_clipped,
        }))
    }
}

pub(super) fn clip_chars(text: String, max_chars: usize) -> (String, bool) {
    match text.char_indices().nth(max_chars) {
        Some((idx, _)) => (text[..idx].to_string(), true),
        None => (text, false),
    }
}

/// Fast line count without parsing content — counts newline bytes in 64KB
/// chunks. The cost is one sequential pass (~2ms for 10MB on SSD). A trailing
/// line without a final newline still counts as one line.
#[allow(dead_code)]
fn count_lines_fast(path: &Path) -> std::io::Result<usize> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut count = 0_usize;
    let mut last_byte = 0_u8;
    let mut saw_any = false;
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            break;
        }
        saw_any = true;
        count += buf.iter().filter(|&&b| b == b'\n').count();
        last_byte = buf[buf.len() - 1];
        let len = buf.len();
        reader.consume(len);
    }
    if !saw_any {
        // Empty file: 0 lines.
        Ok(0)
    } else if last_byte != b'\n' {
        // File does not end with a newline — the trailing content is one more line.
        Ok(count + 1)
    } else {
        // Each \n terminates exactly one line.
        Ok(count)
    }
}

/// Tools host-core gates but does not run itself: the plugin bridge and the
/// user's MCP servers both live in Electron main, so both are forwarded over
/// `plugins.execute` instead of being executed here.
///
/// `mcp_` is treated like `plugin_` for dispatch and read-only-mode purposes.
/// For risk it matches a plugin tool without a valid declaration (`medium`):
/// the user configured the server, but its tools and any risk they self-declare
/// are opaque, so they keep the normal approval path (`permissions.rs`).
pub fn is_desktop_dispatched(tool_name: &str) -> bool {
    tool_name.starts_with("plugin_") || tool_name.starts_with("mcp_")
}

/// How long host-core waits for Electron main to answer an approved
/// desktop-dispatched tool. It must outlast every budget Electron enforces
/// inside it — the plugin tool budget (110s), and the widest MCP leg: a lazy
/// handshake (10s) plus the whole `tools/list` traversal (30s) plus the call
/// (100s) — so the innermost layer reports its own timeout instead of being cut
/// off here (`07-plugins/12-plugin-ipc-and-host-services.md`, ADR 0038).
/// Mirrored by `DESKTOP_TOOL_DISPATCH_TIMEOUT_MS` in
/// `packages/shared/src/rpc-timeouts.ts`, which sizes the transport deadline
/// around it. The admission queue wait happens before this budget starts, so
/// that transport deadline carries it instead of this constant.
pub const DESKTOP_TOOL_DISPATCH_TIMEOUT_MS: u64 = 150_000;

/// Dispatch deadline for a desktop-dispatched tool. The sidecar sends no
/// `timeoutMs` for these tools, so the default is what normally applies.
pub fn desktop_dispatch_timeout_ms(requested: Option<u64>) -> u64 {
    requested.unwrap_or(DESKTOP_TOOL_DISPATCH_TIMEOUT_MS)
}

#[cfg(test)]
pub async fn execute_tool(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    tool_name: &str,
    args: &Value,
    timeout_ms: u64,
) -> ToolsExecuteResult {
    let command_shell_id = shell::catalog(None)
        .effective
        .map(|option| option.id)
        .unwrap_or_else(|| shell::default_shell_id().to_string());
    execute_tool_with_options(
        workspace,
        scratch,
        tool_name,
        args,
        Some(timeout_ms),
        if tool_name == "Bash" {
            Some(BashExecutionOptions::local(
                command_shell_id,
                Some(timeout_ms),
            ))
        } else {
            None
        },
    )
    .await
}

#[cfg(test)]
pub async fn execute_tool_with_options(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    tool_name: &str,
    args: &Value,
    timeout_ms: Option<u64>,
    bash_options: Option<BashExecutionOptions>,
) -> ToolsExecuteResult {
    execute_tool_with_path_access(
        workspace,
        scratch,
        tool_name,
        args,
        ToolExecutionOptions {
            timeout_ms,
            bash_options,
            allow_external_paths: false,
            hashline: None,
            visualization_root: None,
        },
    )
    .await
}

/// Run a synchronous file-tool body on Tokio's blocking pool so a long
/// traversal, read, or rg child wait cannot occupy an async worker (#1071).
async fn run_file_tool(
    workspace: Option<&Path>,
    roots: ContainedRoots,
    tool_name: &str,
    args: &Value,
    allow_external_paths: bool,
    hashline: Option<&HashlineContext<'_>>,
    lease: Option<(
        Arc<crate::tool_budget::ToolPermit>,
        Arc<crate::file_resources::FileResources>,
    )>,
) -> Result<Value, hashline::ToolError> {
    let workspace = workspace.map(Path::to_path_buf);
    let tool_name = tool_name.to_string();
    let args = args.clone();
    let hashline = hashline.map(|ctx| (ctx.session_id.to_string(), ctx.store.clone()));
    #[cfg(test)]
    let test_rg = grep_rg::current_test_rg();
    tokio::task::spawn_blocking(move || {
        // Dropping the transport future does not stop this closure. It must
        // retain the lease until the actual filesystem body has returned.
        let _file_lease = lease;
        #[cfg(test)]
        file_lease_tests::pause(
            workspace.as_deref(),
            args.get("path").and_then(Value::as_str),
        );
        if let Some((_, resources)) = &_file_lease {
            resources
                .validate(
                    workspace.as_deref(),
                    &roots,
                    &tool_name,
                    &args,
                    allow_external_paths,
                )
                .map_err(|e| hashline::ToolError::new("TOOL_FAILED", e))?;
        }
        // The test rg override is thread-local; carry it onto the blocking
        // thread for the duration of the body.
        #[cfg(test)]
        let _test_rg = test_rg.map(grep_rg::install_test_rg);
        let hashline = hashline.as_ref().map(|(id, store)| HashlineContext {
            session_id: id,
            store,
        });
        let (workspace, roots, hashline) = (workspace.as_deref(), &roots, hashline.as_ref());
        let args = &args;
        match tool_name.as_str() {
            "Read" => tool_read(workspace, roots, args, allow_external_paths, hashline)
                .map_err(Into::into),
            "Glob" => tool_glob(workspace, roots, args, allow_external_paths).map_err(Into::into),
            "Grep" => tool_grep(workspace, roots, args, allow_external_paths, hashline)
                .map_err(Into::into),
            "Write" => tool_write(workspace, roots, args, allow_external_paths, hashline)
                .map_err(Into::into),
            // "Edit": the caller routes only these five file tools here.
            _ => tool_edit(workspace, roots, args, allow_external_paths, hashline),
        }
    })
    .await
    .map_err(|error| hashline::ToolError::new("INTERNAL", format!("tool task failed: {error}")))?
}

/// Execute a builtin tool after the host permission gate has decided whether
/// an explicit outside-workspace path is allowed for this call.
pub async fn execute_tool_with_path_access(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    tool_name: &str,
    args: &Value,
    options: ToolExecutionOptions<'_>,
) -> ToolsExecuteResult {
    execute_tool_with_file_lease(workspace, scratch, tool_name, args, options, None, None).await
}

pub async fn execute_tool_with_file_lease(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    tool_name: &str,
    args: &Value,
    options: ToolExecutionOptions<'_>,
    file_lease: Option<Arc<crate::tool_budget::ToolPermit>>,
    resources: Option<Arc<crate::file_resources::FileResources>>,
) -> ToolsExecuteResult {
    let ToolExecutionOptions {
        timeout_ms: requested_timeout_ms,
        bash_options,
        allow_external_paths,
        hashline,
        visualization_root,
    } = options;
    let started = Instant::now();
    let timeout_ms = effective_timeout_ms(tool_name, requested_timeout_ms);
    let tool_call_id = bash_options
        .as_ref()
        .map(|options| options.tool_call_id.clone())
        .unwrap_or_else(|| "local".into());
    let command_shell_id = bash_options
        .as_ref()
        .map(|options| options.command_shell_id.clone());
    // Scratch is created lazily, and only for tools that can produce files
    // there — Read/Glob/Grep on a session that never wrote scratch files
    // should not leave empty directories behind.
    if matches!(tool_name, "Write" | "Edit" | "Bash") {
        if let Some(dir) = scratch {
            let _ = std::fs::create_dir_all(dir);
        }
    }
    // The visualization dir is created only when a Write/Edit actually
    // targets it, so ordinary sessions never get an empty directory (D671).
    if matches!(tool_name, "Write" | "Edit") {
        if let (Some(dir), Some(path)) =
            (visualization_root, args.get("path").and_then(Value::as_str))
        {
            if crate::visualizations::contains_session_path(dir, path) {
                if let Err(error) = crate::visualizations::ensure_session_root(dir) {
                    tracing::warn!(%error, "failed to create visualization directory");
                }
            }
        }
    }
    let result: Result<Value, hashline::ToolError> = match tool_name {
        // Authorize desktop-owned local tools through the normal host gate.
        // Only the trusted desktop process executes them after this check.
        "GenerateImages" | "Computer" => Ok(serde_json::json!({ "authorized": true })),
        "Read" | "Glob" | "Grep" | "Write" | "Edit" => {
            run_file_tool(
                workspace,
                ContainedRoots::scratch_only(scratch).with(
                    ToolRoot::Visualization,
                    visualization_root.map(Path::to_path_buf),
                ),
                tool_name,
                args,
                allow_external_paths,
                hashline.as_ref(),
                file_lease.zip(resources),
            )
            .await
        }
        "Bash" => {
            let options = bash_options.unwrap_or_else(|| {
                let id = shell::catalog(None)
                    .effective
                    .map(|option| option.id)
                    .unwrap_or_else(|| shell::default_shell_id().to_string());
                BashExecutionOptions::local(id, timeout_ms)
            });
            tool_bash(workspace, scratch, args, options)
                .await
                .map_err(Into::into)
        }
        other if is_desktop_dispatched(other) => Err(hashline::ToolError::new(
            "TOOL_NOT_FOUND",
            format!("{other} requires the desktop runner (dispatched via plugins.execute)"),
        )),
        other => Err(hashline::ToolError::new(
            "TOOL_NOT_FOUND",
            format!("unknown tool: {other}"),
        )),
    };

    match result {
        Ok(content) => {
            // Preserve Bash stdout/stderr/exitCode for the model, but still
            // surface a non-zero command as a failed tool result. Previously
            // the shell process could exit 1/128 while the outer tool stayed
            // successful, which hid command failures from the UI and timing
            // logs and encouraged blind patch retries.
            let command_failed = tool_name == "Bash"
                && match content.get("exitCode") {
                    Some(Value::Number(code)) => code.as_i64() != Some(0),
                    Some(Value::Null) => true,
                    _ => false,
                };
            ToolsExecuteResult {
                tool_call_id,
                ok: !command_failed,
                is_error: command_failed.then_some(true),
                content,
                duration_ms: started.elapsed().as_millis() as u64,
                denied: None,
                error_code: command_failed.then_some("TOOL_FAILED".into()),
                command_shell_id,
            }
        }
        Err(err) => {
            let read_path_is_directory = err.code == READ_PATH_IS_DIRECTORY;
            let public_code = if read_path_is_directory {
                "INVALID_ARGUMENT".to_string()
            } else {
                err.code
            };
            let mut content = json!({ "error": err.message, "code": public_code.clone() });
            if let Some(extra) = err.extra.as_object() {
                for (key, value) in extra {
                    if key != "error" && key != "code" {
                        content[key] = value.clone();
                    }
                }
            }
            if read_path_is_directory {
                content["suggestedTool"] = json!("Glob");
                content["suggestedArgs"] = json!({
                    "path": args.get("path").and_then(Value::as_str).unwrap_or_default(),
                    "pattern": "**/*",
                });
            }
            ToolsExecuteResult {
                tool_call_id,
                ok: false,
                is_error: Some(true),
                content,
                duration_ms: started.elapsed().as_millis() as u64,
                denied: Some(
                    public_code == "TOOL_DENIED" || public_code == "PATH_OUTSIDE_WORKSPACE",
                ),
                error_code: Some(public_code),
                command_shell_id,
            }
        }
    }
}

fn require_workspace(workspace: Option<&Path>) -> Result<&Path, (String, String)> {
    workspace.ok_or_else(|| ("WORKSPACE_REQUIRED".into(), "No workspace is open".into()))
}

/// Path shown to the model and recorded downstream: workspace files keep the
/// familiar workspace-relative form; scratch files stay absolute so they are
/// unambiguous (the model addresses scratch by absolute path only).
fn display_tool_path(root_kind: ToolRoot, workspace_root: &Path, resolved: &Path) -> String {
    match root_kind {
        ToolRoot::Workspace => relative_display(workspace_root, resolved),
        ToolRoot::Scratch | ToolRoot::Visualization | ToolRoot::External => {
            resolved.to_string_lossy().to_string()
        }
    }
}

/// The visualization root holds only HTML fragments served to sandboxed
/// cards (D671): Write/Edit there must target an `.html` file.
fn ensure_visualization_fragment(
    roots: &ContainedRoots,
    root_kind: ToolRoot,
    resolved: &Path,
) -> Result<(), (String, String)> {
    if root_kind != ToolRoot::Visualization {
        return Ok(());
    }
    // The renderer can only address `<root>/<file>.html`, so nested paths and
    // other extensions would produce files no card can ever show.
    let direct_child = roots
        .iter()
        .find(|root| root.kind == ToolRoot::Visualization)
        .filter(|root| root.allows_implicit_access())
        .and_then(|root| crate::workspace::simple_canonicalize(&root.path).ok())
        .is_some_and(|root| resolved.parent() == Some(root.as_path()));
    if !direct_child || !crate::visualizations::is_fragment_path(resolved) {
        return Err((
            "VISUALIZATION_HTML_ONLY".into(),
            "Only .html fragments directly inside the visualization directory can be written there"
                .into(),
        ));
    }
    Ok(())
}

fn root_label(root_kind: ToolRoot) -> &'static str {
    match root_kind {
        ToolRoot::Workspace => "workspace",
        ToolRoot::Scratch => "scratch",
        ToolRoot::Visualization => "visualization",
        ToolRoot::External => "external",
    }
}

/// Image extensions Read returns as an inline image block instead of refusing
/// them as binary content. Mirrors the mime types pi-ai can attach to a tool
/// result for vision models (issue #1073); everything else, including svg,
/// keeps the text/binary refusal below.
fn inline_image_mime(extension: &str) -> Option<&'static str> {
    match extension {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

/// Read an image file and return it as a structured image block. The runtime
/// converts a top-level `images` array into pi-ai `ImageContent` blocks, so a
/// vision-capable model receives the picture itself instead of a binary-file
/// refusal (issue #1073). Signature bytes are checked so a text file with an
/// image extension is never inlined as picture data.
fn read_image_block(
    resolved: &Path,
    display: &str,
    size: u64,
    mime: &str,
) -> Result<Value, (String, String)> {
    // Matches MAX_INLINE_IMAGE_BYTES in packages/shared/src/attachment-limits.ts;
    // host-core cannot import the TS constant.
    const MAX_INLINE_IMAGE_BYTES: usize = 10_000_000;
    if size > MAX_INLINE_IMAGE_BYTES as u64 {
        return Err((
            "TOOL_FAILED".into(),
            format!(
                "{display} is {size} bytes; images above {MAX_INLINE_IMAGE_BYTES} bytes are not inlined"
            ),
        ));
    }
    let file = File::open(resolved).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            (
                "FILE_NOT_FOUND".into(),
                format!("File not found: {display}"),
            )
        } else {
            ("TOOL_FAILED".into(), format!("read failed: {e}"))
        }
    })?;
    let mut bytes = Vec::with_capacity(size as usize);
    file.take((MAX_INLINE_IMAGE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| ("TOOL_FAILED".into(), format!("read failed: {e}")))?;
    if bytes.len() > MAX_INLINE_IMAGE_BYTES {
        return Err((
            "TOOL_FAILED".into(),
            format!(
                "{display} exceeds {MAX_INLINE_IMAGE_BYTES} bytes; images above this limit are not inlined"
            ),
        ));
    }
    let size = bytes.len();
    let signature_ok = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/gif" => bytes.starts_with(b"GIF8"),
        "image/webp" => bytes.len() >= 12 && &bytes[8..12] == b"WEBP",
        _ => false,
    };
    if !signature_ok {
        return Err((
            "TOOL_BINARY_CONTENT".into(),
            format!("{display} does not look like a valid {mime} image"),
        ));
    }
    // A small file can still exceed the pixel size providers accept; inlining
    // it would fail every later request that replays this result (#1913).
    if let Some((width, height)) = image_dimensions::probe_image_dimensions(&bytes) {
        let limit = image_dimensions::MAX_INLINE_IMAGE_EDGE_PX;
        if width.max(height) > limit {
            return Err((
                "TOOL_FAILED".into(),
                format!(
                    "{display} is {width}x{height} px; images whose longest edge exceeds {limit} px are not inlined"
                ),
            ));
        }
    }
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(json!({
        "path": display,
        "text": format!("Image file {display} ({size} bytes, {mime}); the image is attached to this result."),
        "images": [{ "data": data, "mimeType": mime }],
    }))
}

fn tool_read(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    hashline: Option<&HashlineContext<'_>>,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "path required".into()))?;
    let (resolved, root_kind) =
        resolve_tool_path_with_external(root, roots, path, allow_external_paths)
            .map_err(|e| (e.clone(), e))?;
    if ignore_rules::is_sensitive_path(&resolved) {
        return Err(ignore_rules::denied_error(path));
    }
    let offset = args
        .get("offset")
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
        .min(usize::MAX as u64) as usize;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .map(|v| v.min(usize::MAX as u64) as usize)
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_READ_LINES)
        .min(BUDGET_SEARCH.max_lines);

    let meta = std::fs::metadata(&resolved).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ("FILE_NOT_FOUND".into(), format!("File not found: {path}"))
        } else {
            ("TOOL_FAILED".into(), format!("read failed: {e}"))
        }
    })?;
    if meta.is_dir() {
        return Err((
            READ_PATH_IS_DIRECTORY.into(),
            format!(
                "Read requires a file, but {path} is a directory; use Glob with path={path:?} and pattern=\"**/*\" (activate Glob first if it is deferred)"
            ),
        ));
    }
    if !meta.is_file() {
        return Err((
            "INVALID_ARGUMENT".into(),
            format!("Read requires a regular file: {path}"),
        ));
    }
    let display = display_tool_path(root_kind, root, &resolved);
    let extension = resolved
        .extension()
        .map(|ext| ext.to_string_lossy().to_lowercase());
    if let Some(ext) = &extension {
        if let Some(mime) = inline_image_mime(ext) {
            return read_image_block(&resolved, &display, meta.len(), mime);
        }
        if BINARY_EXTENSIONS.contains(&ext.as_str()) {
            return Err((
                "TOOL_BINARY_CONTENT".into(),
                format!("{display} is a binary file (.{ext}) and has no text to read"),
            ));
        }
    }

    let bytes = std::fs::read(&resolved).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ("FILE_NOT_FOUND".into(), format!("File not found: {path}"))
        } else {
            ("TOOL_FAILED".into(), format!("read failed: {e}"))
        }
    })?;
    if hashline::looks_binary_bytes(&bytes) {
        return Err((
            "TOOL_BINARY_CONTENT".into(),
            format!("{display} looks like binary content and was not read as text"),
        ));
    }

    let file = hashline::normalize_file(&bytes);
    let tag = hashline::tag_of_lf_text(&file.text);
    let total_line_count = hashline::split_lines(&file.text).len();
    let window = hashline::format_read_window(
        &display,
        &file,
        &tag,
        offset,
        limit,
        MAX_LINE_CHARS,
        BUDGET_SEARCH.max_bytes,
    );
    hashline::record_read(
        hashline,
        &hashline::canonical_key(&resolved),
        &file,
        &tag,
        window.seen_lines.clone(),
    );

    let mut notes: Vec<String> = Vec::new();
    if window.line_count == 0 && offset > 0 {
        notes.push(format!(
            "offset {offset} is past the end of the file ({total_line_count} lines total)"
        ));
    }
    if window.budget_capped {
        notes.push(format!(
            "stopped at the {}KB result budget",
            BUDGET_SEARCH.max_bytes / 1024
        ));
    }
    if window.has_more {
        notes.push(format!(
            "{total_line_count} lines total; next offset is {}",
            offset + window.line_count
        ));
    } else if !(window.line_count == 0 && offset > 0) {
        notes.push(format!("end of file ({total_line_count} lines total)"));
    }
    if window.clipped_lines > 0 {
        notes.push(format!(
            "{} line(s) longer than {MAX_LINE_CHARS} characters were cut",
            window.clipped_lines
        ));
    }

    let mut out = json!({
        "path": display,
        "root": root_label(root_kind),
        "content": window.content,
        "tag": tag,
        "truncated": window.budget_capped || window.clipped_lines > 0,
        "offset": offset,
        "lineCount": window.line_count,
        "totalLines": total_line_count,
        "fileBytes": meta.len(),
    });
    if !notes.is_empty() {
        out["notice"] = json!(notes.join("; "));
    }
    Ok(out)
}

fn tool_write(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    hashline: Option<&HashlineContext<'_>>,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "path required".into()))?;
    let content = args
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "content required".into()))?;
    let content = hashline::strip_write_markup(content);
    let (resolved, root_kind) =
        resolve_tool_path_with_external(root, roots, path, allow_external_paths)
            .map_err(|e| (e.clone(), e))?;
    if ignore_rules::is_sensitive_path(&resolved) {
        return Err(ignore_rules::denied_error(path));
    }
    ensure_visualization_fragment(roots, root_kind, &resolved)?;
    if root_kind != ToolRoot::Visualization {
        if let Some(parent) = resolved.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| ("TOOL_FAILED".into(), format!("mkdir failed: {e}")))?;
        }
    }
    std::fs::write(&resolved, &content).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ("FILE_NOT_FOUND".into(), format!("File not found: {path}"))
        } else {
            ("TOOL_FAILED".into(), format!("write failed: {e}"))
        }
    })?;
    let landed = std::fs::read(&resolved)
        .map_err(|e| ("TOOL_FAILED".into(), format!("read back failed: {e}")))?;
    let file = hashline::normalize_file(&landed);
    let tag = hashline::tag_of_lf_text(&file.text);
    let display = display_tool_path(root_kind, root, &resolved);
    hashline::record_write(hashline, &hashline::canonical_key(&resolved), &file, &tag);
    Ok(json!({
        "path": display,
        "root": root_label(root_kind),
        "bytes": content.len(),
        "tag": tag,
        "header": hashline::section_header(&display, &tag),
    }))
}

/// Lower a legacy `old_string`/`new_string` replacement to one line-anchored op.
///
/// The match may start or end mid-line (#1106), so the op is derived from the
/// full substring result and anchors only the lines that actually differ;
/// returns `None` when the replacement changes nothing.
fn legacy_replace_ops(text: &str, start: usize, old: &str, new: &str) -> Option<String> {
    let replaced = format!("{}{new}{}", &text[..start], &text[start + old.len()..]);
    let old_lines = hashline::split_lines(text);
    let new_lines = hashline::split_lines(&replaced);
    let prefix = old_lines
        .iter()
        .zip(&new_lines)
        .take_while(|(old, new)| old == new)
        .count();
    let suffix = old_lines[prefix..]
        .iter()
        .rev()
        .zip(new_lines[prefix..].iter().rev())
        .take_while(|(old, new)| old == new)
        .count();
    let old_end = old_lines.len() - suffix;
    let new_span = &new_lines[prefix..new_lines.len() - suffix];
    let first = prefix + 1;
    let mut ops = if prefix == old_end {
        if new_span.is_empty() {
            return None;
        }
        if prefix == 0 {
            "PUT <1:\n".to_string()
        } else {
            format!("PUT >{prefix}:\n")
        }
    } else if new_span.is_empty() {
        return Some(format!("CUT {first}.={old_end}\n"));
    } else {
        format!("PUT {first}.={old_end}:\n")
    };
    for line in new_span {
        ops.push('+');
        ops.push_str(line);
        ops.push('\n');
    }
    Some(ops)
}

fn tool_edit(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    hashline: Option<&HashlineContext<'_>>,
) -> Result<Value, hashline::ToolError> {
    let root = require_workspace(workspace).map_err(|(c, m)| hashline::ToolError::new(c, m))?;
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| hashline::ToolError::new("INVALID_ARGUMENT", "path required"))?;
    let (resolved, root_kind) =
        resolve_tool_path_with_external(root, roots, path, allow_external_paths)
            .map_err(|e| hashline::ToolError::new(e.clone(), e))?;
    if ignore_rules::is_sensitive_path(&resolved) {
        let (code, message) = ignore_rules::denied_error(path);
        return Err(hashline::ToolError::new(code, message));
    }
    ensure_visualization_fragment(roots, root_kind, &resolved)
        .map_err(|(code, message)| hashline::ToolError::new(code, message))?;
    let live = std::fs::read(&resolved).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            hashline::ToolError::new("FILE_NOT_FOUND", format!("File not found: {path}"))
        } else {
            hashline::ToolError::new("TOOL_FAILED", format!("read failed: {e}"))
        }
    })?;
    let legacy_old = args.get("old_string").and_then(Value::as_str);
    let legacy_new = args.get("new_string").and_then(Value::as_str);
    let (tag, ops) = match (
        args.get("tag").and_then(Value::as_str),
        args.get("ops").and_then(Value::as_str),
        legacy_old,
        legacy_new,
    ) {
        (Some(tag), Some(ops), _, _) => (tag.to_string(), ops.to_string()),
        (None, None, Some(old), Some(new)) => {
            let file = hashline::normalize_file(&live);
            let tag = hashline::tag_of_lf_text(&file.text);
            let matches: Vec<_> = file
                .text
                .match_indices(old)
                .map(|(start, _)| start)
                .collect();
            if matches.is_empty() {
                return Err(hashline::ToolError::new(
                    "EDIT_LEGACY_MATCH_FAILED",
                    format!(
                        "old_string not found in {path}; re-read the file to verify the content"
                    ),
                ));
            }
            if matches.len() > 1 {
                return Err(hashline::ToolError::new(
                    "EDIT_LEGACY_MATCH_FAILED",
                    format!(
                        "old_string must match exactly once; found {} matches in {path}",
                        matches.len()
                    ),
                ));
            }
            let ops = legacy_replace_ops(&file.text, matches[0], old, new).ok_or_else(|| {
                hashline::ToolError::new(
                    "EDIT_NO_CHANGE",
                    "new_string is identical to old_string; nothing to change",
                )
            })?;
            (tag, ops)
        }
        (None, _, _, _) => {
            return Err(hashline::ToolError::new(
                "EDIT_TAG_REQUIRED",
                "tag required; pass the 4-hex tag from the latest Read, Grep, Write, or Edit",
            ));
        }
        (_, None, _, _) => {
            return Err(hashline::ToolError::new("INVALID_ARGUMENT", "ops required"));
        }
    };
    let display = display_tool_path(root_kind, root, &resolved);
    let canonical = hashline::canonical_key(&resolved);
    let (file, success) = hashline::apply_edit(
        &display,
        &canonical,
        &tag,
        &ops,
        &live,
        hashline.map(|c| c.session_id),
        hashline.map(|c| c.store),
    )?;

    if success.delete_file {
        ensure_visualization_fragment(roots, root_kind, &resolved)
            .map_err(|(code, message)| hashline::ToolError::new(code, message))?;
        std::fs::remove_file(&resolved)
            .map_err(|e| hashline::ToolError::new("TOOL_FAILED", format!("delete failed: {e}")))?;
        hashline::invalidate_path(hashline, &canonical);
        return Ok(json!({
            "path": display,
            "root": root_label(root_kind),
            "deleted": true,
            "ops": success.ops_echo,
            "warnings": success.warnings,
        }));
    }

    let bytes = hashline::encode_success(&file);
    if let Some(dest) = &success.moved_to {
        let (dest_resolved, dest_root) =
            resolve_tool_path_with_external(root, roots, dest, allow_external_paths)
                .map_err(|e| hashline::ToolError::new(e.clone(), e))?;
        if ignore_rules::is_sensitive_path(&dest_resolved) {
            let (code, message) = ignore_rules::denied_error(dest);
            return Err(hashline::ToolError::new(code, message));
        }
        ensure_visualization_fragment(roots, dest_root, &dest_resolved)
            .map_err(|(code, message)| hashline::ToolError::new(code, message))?;
        // Both paths have passed the same canonical, permission-aware resolver.
        // Writing then unlinking an alias of the source would delete the file.
        if dest_resolved == resolved {
            return Err(hashline::ToolError::new(
                "EDIT_NO_CHANGE",
                "MV destination resolves to the source file; choose a different destination",
            ));
        }
        if dest_root != ToolRoot::Visualization {
            if let Some(parent) = dest_resolved.parent() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    hashline::ToolError::new("TOOL_FAILED", format!("mkdir failed: {e}"))
                })?;
            }
        }
        ensure_visualization_fragment(roots, root_kind, &resolved)
            .map_err(|(code, message)| hashline::ToolError::new(code, message))?;
        std::fs::write(&dest_resolved, &bytes)
            .map_err(|e| hashline::ToolError::new("TOOL_FAILED", format!("write failed: {e}")))?;
        std::fs::remove_file(&resolved)
            .map_err(|e| hashline::ToolError::new("TOOL_FAILED", format!("move failed: {e}")))?;
        hashline::invalidate_path(hashline, &canonical);
        let dest_display = display_tool_path(dest_root, root, &dest_resolved);
        let dest_file = hashline::normalize_file(&bytes);
        hashline::record_write(
            hashline,
            &hashline::canonical_key(&dest_resolved),
            &dest_file,
            &success.tag,
        );
        return Ok(json!({
            "path": dest_display,
            "root": root_label(dest_root),
            "tag": success.tag,
            "header": hashline::section_header(&dest_display, &success.tag),
            "movedFrom": display,
            "ops": success.ops_echo,
            "warnings": success.warnings,
        }));
    }

    ensure_visualization_fragment(roots, root_kind, &resolved)
        .map_err(|(code, message)| hashline::ToolError::new(code, message))?;
    std::fs::write(&resolved, &bytes)
        .map_err(|e| hashline::ToolError::new("TOOL_FAILED", format!("write failed: {e}")))?;
    hashline::record_write(hashline, &canonical, &file, &success.tag);
    Ok(json!({
        "path": display,
        "root": root_label(root_kind),
        "tag": success.tag,
        "header": hashline::section_header(&display, &success.tag),
        "ops": success.ops_echo,
        "warnings": success.warnings,
    }))
}

fn build_glob_set(pattern: &str) -> Result<globset::GlobSet, (String, String)> {
    // Models and users commonly prefix workspace-relative patterns with `./`
    // (for example `./src/*.ts`). Walk results are already relative paths
    // without that prefix, so normalize only redundant leading `./` segments.
    // Keep absolute paths, `../`, separators elsewhere, and all other glob
    // semantics untouched.
    let normalized = pattern.trim_start_matches("./");
    let glob = globset::GlobBuilder::new(normalized)
        .literal_separator(true)
        .build()
        .map_err(|e| ("INVALID_ARGUMENT".into(), e.to_string()))?;
    let mut set = globset::GlobSetBuilder::new();
    set.add(glob);
    set.build()
        .map_err(|e| ("INVALID_ARGUMENT".into(), e.to_string()))
}

/// A pattern matches either the path relative to the search root or the bare
/// file name, so both `src/**/*.ts` and `*.ts` do what the caller meant.
/// Returning nothing for `*.ts` is what sends the model back to shell `find`.
fn glob_matches(set: &globset::GlobSet, relative: &Path) -> bool {
    if set.is_match(relative) {
        return true;
    }
    relative
        .file_name()
        .map(|name| set.is_match(Path::new(name)))
        .unwrap_or(false)
}

/// Resolve the optional `path` argument to a search root.
///
/// Returns the root plus whether it was explicitly scoped, which decides how
/// ignore files apply: an explicit path is an explicit request, so only ignore
/// files at or below it count. Otherwise a `path` pointing into an ignored tree
/// (`node_modules`, `dist`) would be filtered to zero matches by the
/// workspace's own `.gitignore` — again pushing the model back to the shell.
#[derive(Debug, Clone, Copy)]
enum SearchPathKind {
    DirectoryOnly,
    FileOrDirectory,
}

fn search_root(
    root: &Path,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    expected: SearchPathKind,
) -> Result<(PathBuf, ToolRoot, bool), (String, String)> {
    match args
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        Some(path) => {
            let (resolved, kind) =
                resolve_tool_path_with_external(root, roots, path, allow_external_paths)
                    .map_err(|e| (e.clone(), e))?;
            let accepted = resolved.is_dir()
                || matches!(expected, SearchPathKind::FileOrDirectory) && resolved.is_file();
            if !accepted {
                let expected_label = match expected {
                    SearchPathKind::DirectoryOnly => "a directory",
                    SearchPathKind::FileOrDirectory => "a file or directory",
                };
                return Err((
                    "INVALID_ARGUMENT".into(),
                    format!("path is not {expected_label}: {path}"),
                ));
            }
            Ok((resolved, kind, true))
        }
        None => Ok((root.to_path_buf(), ToolRoot::Workspace, false)),
    }
}

fn candidate_files(
    search_root: &Path,
    ignore_root: &Path,
    scoped: bool,
    include: Option<&globset::GlobSet>,
    max_files: usize,
) -> (Vec<PathBuf>, bool) {
    if search_root.is_file() {
        if ignore_rules::is_sensitive_path(search_root) {
            return (Vec::new(), false);
        }
        let relative = search_root
            .file_name()
            .map(Path::new)
            .unwrap_or(search_root);
        if include.is_some_and(|set| !glob_matches(set, relative)) {
            return (Vec::new(), false);
        }
        return (vec![search_root.to_path_buf()], false);
    }

    let mut walker = WalkBuilder::new(search_root);
    walker.hidden(false).git_ignore(true);
    if scoped {
        walker.parents(false);
    }
    ignore_rules::configure_walker(&mut walker, ignore_root, scoped);
    let mut candidates: Vec<(PathBuf, SystemTime)> = Vec::new();
    let mut capped = false;
    for entry in walker.build().flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let relative = path.strip_prefix(search_root).unwrap_or(path);
        if let Some(set) = include {
            if !glob_matches(set, relative) {
                continue;
            }
        }
        if candidates.len() >= max_files {
            capped = true;
            break;
        }
        let mtime = entry
            .metadata()
            .ok()
            .and_then(|meta| meta.modified().ok())
            .unwrap_or(UNIX_EPOCH);
        candidates.push((path.to_path_buf(), mtime));
    }
    // Most recently touched first: the file someone just edited is far more
    // likely to be the one the question is about than an alphabetically early
    // one, so a capped result keeps the useful half.
    candidates.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    (
        candidates.into_iter().map(|(path, _)| path).collect(),
        capped,
    )
}

fn tool_glob(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let pattern = args
        .get("pattern")
        .and_then(|v| v.as_str())
        .unwrap_or("**/*");
    let set = build_glob_set(pattern)?;
    let (search_dir, root_kind, scoped) = search_root(
        root,
        roots,
        args,
        allow_external_paths,
        SearchPathKind::DirectoryOnly,
    )?;
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .map(|v| v.min(GLOB_MAX_LIMIT as u64) as usize)
        .filter(|v| *v > 0)
        .unwrap_or(GLOB_DEFAULT_LIMIT);

    let ignore_root = if root_kind == ToolRoot::Workspace {
        root
    } else {
        search_dir.as_path()
    };
    let (files, mut truncated) = candidate_files(
        &search_dir,
        ignore_root,
        scoped,
        Some(&set),
        GLOB_MAX_LIMIT * 8,
    );
    let mut matches: Vec<String> = Vec::new();
    let mut bytes = 0_usize;
    for path in &files {
        if matches.len() >= limit {
            truncated = true;
            break;
        }
        let shown = display_tool_path(root_kind, root, path);
        bytes += shown.len() + 8;
        if bytes > BUDGET_SEARCH.max_bytes {
            truncated = true;
            break;
        }
        matches.push(shown);
    }

    let mut out = json!({
        "matches": matches,
        "count": matches.len(),
        "truncated": truncated,
    });
    if truncated {
        out["notice"] = json!(format!(
            "more files match; raise limit (max {GLOB_MAX_LIMIT}) or narrow pattern/path. Results are ordered by modification time, newest first"
        ));
    }
    Ok(out)
}

fn tool_grep(
    workspace: Option<&Path>,
    roots: &ContainedRoots,
    args: &Value,
    allow_external_paths: bool,
    hashline: Option<&HashlineContext<'_>>,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let pattern = args
        .get("pattern")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "pattern required".into()))?;
    let re = RegexBuilder::new(pattern)
        .case_insensitive(
            args.get("caseInsensitive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
        )
        .build()
        .map_err(|e| ("INVALID_ARGUMENT".into(), e.to_string()))?;
    let (search_dir, root_kind, scoped) = search_root(
        root,
        roots,
        args,
        allow_external_paths,
        SearchPathKind::FileOrDirectory,
    )?;
    let include = args
        .get("include")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(build_glob_set)
        .transpose()?;
    let mode = match args.get("outputMode").and_then(|v| v.as_str()) {
        Some("files_with_matches") | Some("files-with-matches") => "filesWithMatches",
        Some(value) => value,
        None => "content",
    };
    if !matches!(mode, "content" | "filesWithMatches" | "count") {
        return Err((
            "INVALID_ARGUMENT".into(),
            format!("unknown outputMode: {mode} (content | filesWithMatches | count)"),
        ));
    }
    let head_limit = args
        .get("headLimit")
        .and_then(|v| v.as_u64())
        .map(|v| v.min(BUDGET_SEARCH.max_lines as u64) as usize)
        .filter(|v| *v > 0)
        .unwrap_or(GREP_DEFAULT_HEAD_LIMIT);
    let include_pattern = args
        .get("include")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|p| !p.is_empty());
    let case_insensitive = args
        .get("caseInsensitive")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let ignore_root = if root_kind == ToolRoot::Workspace {
        root
    } else {
        search_dir.as_path()
    };

    // Prefer a system `rg` when one is installed (Codex's search default).
    // The result shape, budgets, newest-first order, and scoped-ignore rule
    // stay host-defined; a missing or failing binary falls through.
    if let Some(value) = grep_rg::try_system_rg(grep_rg::SystemGrep {
        pattern,
        search_dir: &search_dir,
        workspace_root: root,
        ignore_root,
        root_kind,
        scoped,
        include: include_pattern,
        mode,
        case_insensitive,
        head_limit,
    }) {
        return Ok(mint_grep_tags(
            root,
            roots,
            allow_external_paths,
            mode,
            value,
            hashline,
        ));
    }

    let (files, mut truncated) = candidate_files(
        &search_dir,
        ignore_root,
        scoped,
        include.as_ref(),
        GREP_MAX_CANDIDATE_FILES,
    );

    let mut hits: Vec<Value> = Vec::new();
    let mut counts: Vec<Value> = Vec::new();
    let mut matched_files: Vec<String> = Vec::new();
    let mut total_matches = 0_usize;
    let mut clipped_lines = 0_usize;
    let mut bytes = 0_usize;
    'files: for path in &files {
        let Ok(mut reader) = LineReader::open(path) else {
            continue;
        };
        // Skipped rather than lossily decoded: a regex over mangled bytes
        // produces hits nobody can act on.
        if reader.looks_binary() {
            continue;
        }
        let shown = display_tool_path(root_kind, root, path);
        let mut line_no = 0_usize;
        let mut file_matches = 0_usize;
        // A read error mid-file is treated as end of file: partial matches from
        // what was readable beat dropping the file entirely.
        while let Ok(Some(line)) = reader.next_line(MAX_LINE_CHARS) {
            line_no += 1;
            if !re.is_match(&line.text) {
                continue;
            }
            file_matches += 1;
            total_matches += 1;
            if line.clipped {
                clipped_lines += 1;
            }
            match mode {
                "content" => {
                    // 48 bytes covers the JSON envelope of one hit.
                    bytes += shown.len() + line.text.len() + 48;
                    if hits.len() >= head_limit || bytes > BUDGET_SEARCH.max_bytes {
                        truncated = true;
                        break 'files;
                    }
                    hits.push(json!({
                        "path": shown,
                        "line": line_no,
                        "text": line.text,
                    }));
                }
                // One hit settles it; no reason to read the rest of the file.
                "filesWithMatches" => break,
                _ => {}
            }
        }
        if file_matches == 0 {
            continue;
        }
        matched_files.push(shown.clone());
        if mode == "count" {
            counts.push(json!({ "path": shown, "count": file_matches }));
        }
        if mode != "content" && matched_files.len() >= head_limit {
            truncated = true;
            break;
        }
    }

    Ok(mint_grep_tags(
        root,
        roots,
        allow_external_paths,
        mode,
        grep_output(
            mode,
            hits,
            counts,
            matched_files,
            total_matches,
            clipped_lines,
            truncated,
        ),
        hashline,
    ))
}

pub(super) fn grep_output(
    mode: &str,
    hits: Vec<Value>,
    counts: Vec<Value>,
    matched_files: Vec<String>,
    total_matches: usize,
    clipped_lines: usize,
    truncated: bool,
) -> Value {
    let mut notes: Vec<String> = Vec::new();
    if truncated {
        notes.push(
            "results are truncated (ordered by modification time, newest first); narrow path/include or raise headLimit".into(),
        );
    }
    if clipped_lines > 0 {
        notes.push(format!(
            "{clipped_lines} matching line(s) longer than {MAX_LINE_CHARS} characters were cut"
        ));
    }

    let mut out = match mode {
        "filesWithMatches" => json!({
            "files": matched_files,
            "count": total_matches,
            "truncated": truncated,
        }),
        "count" => json!({
            "counts": counts,
            "count": total_matches,
            "truncated": truncated,
        }),
        _ => json!({
            "matches": hits,
            "count": hits.len(),
            "files": matched_files.len(),
            "truncated": truncated,
        }),
    };
    if !notes.is_empty() {
        out["notice"] = json!(notes.join("; "));
    }
    out
}

fn mint_grep_tags(
    root: &Path,
    roots: &ContainedRoots,
    allow_external_paths: bool,
    mode: &str,
    out: Value,
    hashline: Option<&HashlineContext<'_>>,
) -> Value {
    use std::collections::BTreeMap;
    let mut per_file: BTreeMap<String, Option<Vec<u64>>> = BTreeMap::new();
    match mode {
        "content" => {
            if let Some(matches) = out.get("matches").and_then(|v| v.as_array()) {
                for hit in matches {
                    let Some(path) = hit.get("path").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let line = hit.get("line").and_then(|v| v.as_u64());
                    let entry = per_file
                        .entry(path.to_string())
                        .or_insert_with(|| Some(Vec::new()));
                    if let (Some(list), Some(line)) = (entry.as_mut(), line) {
                        list.push(line);
                    }
                }
            }
        }
        "filesWithMatches" => {
            if let Some(files) = out.get("files").and_then(|v| v.as_array()) {
                for file in files {
                    if let Some(path) = file.as_str() {
                        per_file.insert(path.to_string(), Some(Vec::new()));
                    }
                }
            }
        }
        "count" => {
            if let Some(counts) = out.get("counts").and_then(|v| v.as_array()) {
                for row in counts {
                    if let Some(path) = row.get("path").and_then(|v| v.as_str()) {
                        per_file.insert(path.to_string(), Some(Vec::new()));
                    }
                }
            }
        }
        _ => {}
    }
    let mut tags = serde_json::Map::new();
    for (display, lines) in per_file {
        let Ok((resolved, _)) =
            resolve_tool_path_with_external(root, roots, &display, allow_external_paths)
        else {
            continue;
        };
        let matched = lines.as_deref();
        if let Some((path, tag)) =
            hashline::record_grep_file(hashline, &resolved, &display, matched)
        {
            tags.insert(path, json!(tag));
        }
    }
    hashline::attach_tags(out, tags)
}

#[derive(Debug, Clone, Copy)]
enum OutputStream {
    Stdout,
    Stderr,
}

impl OutputStream {
    fn as_str(self) -> &'static str {
        match self {
            Self::Stdout => "stdout",
            Self::Stderr => "stderr",
        }
    }
}

#[derive(Debug)]
struct OutputChunk {
    stream: OutputStream,
    bytes: Vec<u8>,
}

#[derive(Debug, Default)]
pub(crate) struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut output = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    output.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    if valid > 0 {
                        output.push_str(
                            std::str::from_utf8(&self.pending[..valid])
                                .expect("valid UTF-8 prefix"),
                        );
                        self.pending.drain(..valid);
                        continue;
                    }
                    if let Some(error_len) = error.error_len() {
                        output.push('\u{FFFD}');
                        self.pending.drain(..error_len.max(1));
                        continue;
                    }
                    // An incomplete code point is retained for the next pipe
                    // chunk, so a notification never splits valid UTF-8.
                    break;
                }
            }
        }
        output
    }

    pub(crate) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let output = String::from_utf8_lossy(&self.pending).to_string();
        self.pending.clear();
        output
    }
}

#[derive(Debug)]
struct OutputNotifier {
    tx: Option<mpsc::UnboundedSender<String>>,
    session_id: String,
    tool_call_id: String,
    command_shell_id: String,
    stdout: String,
    stderr: String,
    sent: usize,
    dropped_bytes: u64,
    dropped_lines: u64,
    last_emit: Instant,
}

impl OutputNotifier {
    fn new(options: &BashExecutionOptions) -> Self {
        Self {
            tx: options.output_tx.clone(),
            session_id: options.session_id.clone(),
            tool_call_id: options.tool_call_id.clone(),
            command_shell_id: options.command_shell_id.clone(),
            stdout: String::new(),
            stderr: String::new(),
            sent: 0,
            dropped_bytes: 0,
            dropped_lines: 0,
            last_emit: Instant::now(),
        }
    }

    fn push(&mut self, stream: OutputStream, chunk: String) {
        if chunk.is_empty() {
            return;
        }
        if self.tx.is_none() || self.sent >= MAX_OUTPUT_NOTIFICATIONS {
            self.note_dropped(&chunk);
            return;
        }
        let pending = match stream {
            OutputStream::Stdout => &mut self.stdout,
            OutputStream::Stderr => &mut self.stderr,
        };
        pending.push_str(&chunk);
        if pending.len() >= OUTPUT_NOTIFICATION_MAX_CHUNK_BYTES
            || self.last_emit.elapsed() >= OUTPUT_NOTIFICATION_INTERVAL
        {
            self.flush_stream(stream);
        }
    }

    fn flush_stream(&mut self, stream: OutputStream) {
        let pending = match stream {
            OutputStream::Stdout => &mut self.stdout,
            OutputStream::Stderr => &mut self.stderr,
        };
        if pending.is_empty() {
            return;
        }
        if self.sent >= MAX_OUTPUT_NOTIFICATIONS {
            let dropped = std::mem::take(pending);
            self.note_dropped(&dropped);
            return;
        }
        let chunk = std::mem::take(pending);
        let notification = json!({
            "jsonrpc": "2.0",
            "method": "tools.output",
            "params": {
                "sessionId": self.session_id,
                "toolCallId": self.tool_call_id,
                "commandShellId": self.command_shell_id,
                "stream": stream.as_str(),
                "chunk": chunk,
            }
        });
        if let (Some(tx), Ok(raw)) = (self.tx.as_ref(), serde_json::to_string(&notification)) {
            let _ = tx.send(format!("{raw}\n"));
            self.sent += 1;
            self.last_emit = Instant::now();
        }
    }

    fn note_dropped(&mut self, text: &str) {
        self.dropped_bytes = self.dropped_bytes.saturating_add(text.len() as u64);
        self.dropped_lines = self.dropped_lines.saturating_add(
            text.bytes().filter(|byte| *byte == b'\n').count() as u64
                + u64::from(!text.is_empty() && !text.ends_with('\n')),
        );
    }

    fn finish(&mut self) {
        self.flush_stream(OutputStream::Stdout);
        self.flush_stream(OutputStream::Stderr);
        if self.dropped_bytes == 0 || self.sent >= MAX_OUTPUT_NOTIFICATIONS {
            return;
        }
        let marker = format!(
            "\n\n[tool output notifications truncated: omitted {} bytes and {} lines]",
            self.dropped_bytes, self.dropped_lines
        );
        self.stdout.push_str(&marker);
        self.flush_stream(OutputStream::Stdout);
    }

    fn flush_due(&mut self) {
        if self.last_emit.elapsed() < OUTPUT_NOTIFICATION_INTERVAL {
            return;
        }
        self.flush_stream(OutputStream::Stdout);
        self.flush_stream(OutputStream::Stderr);
    }
}

async fn read_pipe<R>(pipe: Option<R>, stream: OutputStream, tx: mpsc::Sender<OutputChunk>)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let Some(mut pipe) = pipe else {
        return;
    };
    let mut buffer = [0u8; 8192];
    loop {
        match pipe.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => {
                if tx
                    .send(OutputChunk {
                        stream,
                        bytes: buffer[..read].to_vec(),
                    })
                    .await
                    .is_err()
                {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

fn process_output_chunk(
    chunk: OutputChunk,
    stdout: &mut CapturedOutput,
    stderr: &mut CapturedOutput,
    notifier: &mut OutputNotifier,
) {
    let decoded = match chunk.stream {
        OutputStream::Stdout => stdout.push(&chunk.bytes),
        OutputStream::Stderr => stderr.push(&chunk.bytes),
    };
    notifier.push(chunk.stream, decoded);
}

async fn wait_for_cancellation(receiver: &mut Option<watch::Receiver<bool>>) -> bool {
    let Some(receiver) = receiver.as_mut() else {
        return pending::<bool>().await;
    };
    if *receiver.borrow() {
        return true;
    }
    loop {
        if receiver.changed().await.is_err() {
            return pending::<bool>().await;
        }
        if *receiver.borrow() {
            return true;
        }
    }
}

pub(crate) struct SpawnedToolRunner {
    pub(crate) pid: u32,
    pub(crate) ownership: ProcessOwnership,
    control: Option<ChildStdin>,
    pub(crate) stdout: Option<ChildStdout>,
    pub(crate) stderr: Option<ChildStderr>,
    pub(crate) wait_task: tokio::task::JoinHandle<std::io::Result<ExitStatus>>,
}

pub(crate) async fn spawn_tool_runner(
    config: &ToolRunnerStartConfig,
) -> Result<SpawnedToolRunner, (String, String)> {
    #[cfg(not(test))]
    let config_frame =
        encode_runner_config(config).map_err(|error| ("TOOL_FAILED".to_string(), error))?;

    #[cfg(not(test))]
    let mut command = {
        let executable = std::env::current_exe().map_err(|error| {
            (
                "TOOL_FAILED".to_string(),
                format!("failed to resolve host-core executable: {error}"),
            )
        })?;
        let mut command = Command::new(executable);
        command.arg(INTERNAL_TOOL_RUNNER_FLAG);
        command
    };

    // Unit tests run inside libtest's harness rather than the host binary. A
    // direct resolved-shell child keeps those tests focused on ownership and
    // descendant cleanup while production always uses the hidden runner mode.
    #[cfg(test)]
    let mut command = Command::new(&config.program);

    #[cfg(test)]
    {
        command.args(&config.args).current_dir(&config.workspace);
        if let Some(scratch_dir) = config.scratch_dir.as_deref() {
            command.env("PI_SCRATCH_DIR", scratch_dir);
        }
        if let Some(path) = config.env_path.as_deref() {
            command.env("PATH", path);
        }
        for (name, value) in &config.extra_env {
            command.env(name, value);
        }
    }

    #[cfg(not(test))]
    command.stdin(Stdio::piped());
    #[cfg(test)]
    command.stdin(Stdio::null());
    command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(windows_tool_runner_creation_flags(
        windows_breakaway_allowed(),
    ));

    let mut child = spawn_with_retries(&mut command).await?;
    let pid = child.id().unwrap_or_default();
    #[allow(unused_mut)]
    let mut ownership = match ProcessOwnership::assign(&child) {
        Ok(ownership) => ownership,
        Err(error) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err((
                "TOOL_FAILED".into(),
                format!("shell runner process ownership failed: {error}"),
            ));
        }
    };

    #[allow(unused_mut)]
    let mut control = child.stdin.take();
    #[cfg(not(test))]
    {
        let Some(mut control_pipe) = control.take() else {
            let _ = ownership.terminate_fail_closed(pid);
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err((
                "TOOL_FAILED".into(),
                "shell runner did not expose its control pipe".into(),
            ));
        };
        let write_result = control_pipe.write_all(&config_frame).await;
        let flush_result = if write_result.is_ok() {
            control_pipe.flush().await
        } else {
            Ok(())
        };
        if let Err(error) = write_result.and(flush_result) {
            let _ = ownership.terminate_fail_closed(pid);
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err((
                "TOOL_FAILED".into(),
                format!("failed to start shell runner: {error}"),
            ));
        }
        control = Some(control_pipe);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let wait_task = tokio::spawn(async move { child.wait().await });
    Ok(SpawnedToolRunner {
        pid,
        ownership,
        control,
        stdout,
        stderr,
        wait_task,
    })
}

fn terminate_runner_tree(pid: u32, ownership: &mut ProcessOwnership) -> Result<(), String> {
    ownership.terminate_fail_closed(pid)
}

async fn kill_and_reap(
    pid: u32,
    ownership: &mut ProcessOwnership,
    control: &mut Option<ChildStdin>,
    wait_task: &mut tokio::task::JoinHandle<std::io::Result<ExitStatus>>,
) -> Result<(), String> {
    // Closing the control pipe lets the Unix runner apply its own process-group
    // cleanup. The host also terminates the owned tree and waits for the runner
    // so no child is left unreaped.
    control.take();
    let mut termination_error = terminate_runner_tree(pid, ownership).err();
    let mut waited = tokio::time::timeout(PROCESS_TERMINATION_TIMEOUT, &mut *wait_task).await;
    if waited.is_err() {
        if let Err(error) = terminate_runner_tree(pid, ownership) {
            termination_error.get_or_insert(error);
        }
        // A killed runner must eventually be reaped. Do not detach or abort
        // this wait task when the bounded grace period expires.
        waited = Ok((&mut *wait_task).await);
    }

    if let Some(error) = termination_error {
        return Err(error);
    }
    match waited {
        Ok(Ok(Ok(_))) => Ok(()),
        Ok(Ok(Err(error))) => Err(format!("shell runner wait failed: {error}")),
        Ok(Err(error)) => Err(format!("shell runner wait task failed: {error}")),
        Err(_) => Err("shell runner wait timed out".into()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn drain_output(
    output_rx: &mut mpsc::Receiver<OutputChunk>,
    output_closed: &mut bool,
    stdout: &mut CapturedOutput,
    stderr: &mut CapturedOutput,
    notifier: &mut OutputNotifier,
    stdout_task: &mut tokio::task::JoinHandle<()>,
    stderr_task: &mut tokio::task::JoinHandle<()>,
    pid: u32,
    ownership: &mut ProcessOwnership,
    control: &mut Option<ChildStdin>,
) -> Result<(), String> {
    let drain = async {
        while let Some(chunk) = output_rx.recv().await {
            process_output_chunk(chunk, stdout, stderr, notifier);
        }
        *output_closed = true;
    };
    if tokio::time::timeout(PIPE_DRAIN_TIMEOUT, drain)
        .await
        .is_err()
    {
        control.take();
        let termination_error = terminate_runner_tree(pid, ownership).err();
        stdout_task.abort();
        stderr_task.abort();
        let _ = stdout_task.await;
        let _ = stderr_task.await;
        if let Some(error) = termination_error {
            return Err(error);
        }
    } else {
        let _ = stdout_task.await;
        let _ = stderr_task.await;
    }
    Ok(())
}

enum BashStop {
    Exited(Result<Result<ExitStatus, std::io::Error>, tokio::task::JoinError>),
    TimedOut,
    Aborted,
    LifecycleFailed(String),
}

async fn tool_bash(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    args: &Value,
    options: BashExecutionOptions,
) -> Result<Value, (String, String)> {
    let root = require_workspace(workspace)?;
    let command = args
        .get("command")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ("INVALID_ARGUMENT".into(), "command required".into()))?;

    // Background path: register the process with the detached registry and
    // return immediately. No timeout budget, no cancellation wiring — the
    // task outlives the turn by design and is reported via
    // `backgroundTasks.changed` / `backgroundTasks.*` RPC.
    if options.run_in_background {
        let Some(app_state) = options.app_state.as_ref() else {
            return Err((
                "INVALID_ARGUMENT".into(),
                "background execution requires host state (not available for local calls)".into(),
            ));
        };
        let started = crate::background_tasks::spawn_background_task_detached(
            app_state,
            &options.session_id,
            command,
            &options.command_shell_id,
            root,
            scratch,
        )
        .await?;
        return Ok(serde_json::json!({
            "backgroundTaskId": started,
            "job": { "kind": "bash", "id": started },
            "command": command,
            "commandShellId": options.command_shell_id,
        }));
    }

    let timeout_ms = options.timeout_ms.unwrap_or(DEFAULT_BASH_TIMEOUT_MS);
    validate_bash_timeout_ms(timeout_ms)?;

    let resolved = shell::resolve_shell(&options.command_shell_id)
        .map_err(|message| ("SHELL_NOT_FOUND".to_string(), message))?;
    let invocation = shell::build_invocation_for_platform(
        shell::current_platform(),
        &options.command_shell_id,
        resolved.program,
        command,
    )
    .map_err(|message| {
        let code = if message.contains("NUL") || message.contains("too long") {
            "INVALID_ARGUMENT"
        } else {
            "SHELL_NOT_FOUND"
        };
        (code.into(), message)
    })?;

    let config = ToolRunnerStartConfig {
        program: invocation.program,
        args: invocation.args,
        workspace: root.to_path_buf(),
        scratch_dir: scratch.map(|path| {
            shell::format_scratch_dir_for_shell(
                shell::dialect_for_id(&options.command_shell_id),
                path,
            )
        }),
        env_path: shell::user_login_path().map(str::to_string),
        extra_env: options.extra_env.clone(),
    };
    let SpawnedToolRunner {
        pid,
        mut ownership,
        mut control,
        stdout,
        stderr,
        mut wait_task,
    } = spawn_tool_runner(&config).await?;

    // Drain both pipes in small chunks while the child is running. Waiting for
    // the process first can deadlock once a command exceeds the OS pipe size.
    let (chunk_tx, mut output_rx) = mpsc::channel(OUTPUT_CHANNEL_CAPACITY);
    let stdout_task = tokio::spawn(read_pipe(stdout, OutputStream::Stdout, chunk_tx.clone()));
    let stderr_task = tokio::spawn(read_pipe(stderr, OutputStream::Stderr, chunk_tx.clone()));
    drop(chunk_tx);

    let timeout_future = tokio::time::sleep(Duration::from_millis(timeout_ms));
    tokio::pin!(timeout_future);
    let mut cancellation = options.cancellation.clone();
    let mut stdout = CapturedOutput::new(BUDGET_SHELL);
    let mut stderr = CapturedOutput::new(BUDGET_SHELL_ERR);
    let mut notifier = OutputNotifier::new(&options);
    let mut output_tick = tokio::time::interval(OUTPUT_NOTIFICATION_INTERVAL);
    let mut output_closed = false;

    let stop = loop {
        tokio::select! {
            waited = &mut wait_task => {
                break BashStop::Exited(waited);
            }
            chunk = output_rx.recv(), if !output_closed => {
                match chunk {
                    Some(chunk) => process_output_chunk(chunk, &mut stdout, &mut stderr, &mut notifier),
                    None => output_closed = true,
                }
            }
            _ = output_tick.tick() => {
                notifier.flush_due();
            }
            _ = &mut timeout_future => {
                match kill_and_reap(pid, &mut ownership, &mut control, &mut wait_task).await {
                    Ok(()) => break BashStop::TimedOut,
                    Err(error) => break BashStop::LifecycleFailed(error),
                }
            }
            cancelled = wait_for_cancellation(&mut cancellation) => {
                if cancelled {
                    match kill_and_reap(pid, &mut ownership, &mut control, &mut wait_task).await {
                        Ok(()) => break BashStop::Aborted,
                        Err(error) => break BashStop::LifecycleFailed(error),
                    }
                }
            }
        }
    };

    let mut stdout_task = stdout_task;
    let mut stderr_task = stderr_task;
    let drain_result = drain_output(
        &mut output_rx,
        &mut output_closed,
        &mut stdout,
        &mut stderr,
        &mut notifier,
        &mut stdout_task,
        &mut stderr_task,
        pid,
        &mut ownership,
        &mut control,
    )
    .await;
    let stop = match drain_result {
        Ok(()) => stop,
        Err(error) => BashStop::LifecycleFailed(error),
    };
    notifier.push(OutputStream::Stdout, stdout.finish());
    notifier.push(OutputStream::Stderr, stderr.finish());
    notifier.finish();

    match stop {
        BashStop::TimedOut => Err((
            "TOOL_TIMEOUT".into(),
            format!(
                "bash timed out after {timeout_ms}ms and was stopped; \
                 the command did not finish within the Bash tool's timeoutMs budget. \
                 Raise timeoutMs for a legitimately long command, or split the work \
                 into shorter commands that each finish inside the budget"
            ),
        )),
        BashStop::Aborted => Err(("TOOL_ABORTED".into(), "bash aborted".into())),
        BashStop::LifecycleFailed(error) => Err((
            "TOOL_FAILED".into(),
            format!("bash process lifecycle failed: {error}"),
        )),
        BashStop::Exited(waited) => {
            let status = waited
                .map_err(|error| ("TOOL_FAILED".into(), format!("bash wait failed: {error}")))?
                .map_err(|error| ("TOOL_FAILED".into(), format!("bash failed: {error}")))?;
            // The rolling capture keeps stderr's real tail even after the
            // larger in-memory spill ceiling; stdout continues to keep its
            // head. Result budgets are applied only after capture and spill.
            let (stderr, trunc_err) = stderr.preview(scratch, "bash-stderr")?;
            let (stdout, trunc_out) = stdout
                .preview(scratch, "bash-stdout")
                .expect("stdout capture cannot produce a runner error");
            Ok(json!({
                "exitCode": status.code(),
                "stdout": stdout,
                "stderr": stderr,
                "truncated": trunc_out || trunc_err,
                "commandShellId": options.command_shell_id,
            }))
        }
    }
}

fn relative_display(root: &Path, path: &Path) -> String {
    // `path` comes back canonicalized from the resolver; strip against the
    // canonical root spelling too, or symlinked roots (macOS /var vs
    // /private/var) would render absolute.
    //
    // The resolver spells paths with `simple_canonicalize`, so the root must
    // use that same spelling: std `Path::canonicalize` keeps the Windows
    // `\\?\` prefix, which never matches a resolved path and made every
    // workspace-relative label fall back to an absolute one.
    let canonical_root = simple_canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let display = path
        .strip_prefix(&canonical_root)
        .or_else(|_| path.strip_prefix(root))
        .unwrap_or(path)
        .to_string_lossy()
        .to_string();

    // Tool results are protocol-visible: Windows separators are normalized to
    // POSIX spelling, while POSIX filenames may legally contain a literal
    // backslash that must remain round-trippable through Read/Edit.
    #[cfg(windows)]
    {
        display.replace('\\', "/")
    }
    #[cfg(not(windows))]
    {
        display
    }
}

pub fn builtin_tool_defs() -> Value {
    // Descriptions carry the real limits and the scoping parameters on purpose:
    // when a tool looks like it can only do the naive thing, the model routes
    // around it through Bash, and hand-rolled shell pipelines are what blew up
    // context in the first place.
    json!([
        {
            "name": "Read",
            "description": format!(
                "Read a window of an existing regular text file inside the workspace or the session scratch directory. \
                 Read never accepts a directory; activate and use Glob when a directory must be listed or the file name is uncertain. \
                 Returns at most {} lines ({}KB) starting at `offset`; lines longer than {} characters are cut. \
                 `content` is line-numbered (`N:`) under a `[path#TAG]` header; `tag` is the whole-file 4-hex Edit anchor. \
                 `totalLines` is always reported so you know the file scale upfront. \
                 `truncated` is true only when this window was cut short (budget or a clipped line), not merely because the file continues. \
                 For files beyond the default window, Grep to locate the target, then Read the range with offset/limit. \
                 Prefer this over `cat`/`sed`/`head` in Bash.",
                DEFAULT_READ_LINES,
                BUDGET_SEARCH.max_bytes / 1024,
                MAX_LINE_CHARS
            ),
            "risk": "low",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Existing regular file only, never a directory; workspace-relative or absolute inside the scratch directory" },
                    "offset": { "type": "integer", "description": "0-based line to start at (default 0)", "minimum": 0 },
                    "limit": { "type": "integer", "description": format!("Lines to read (default {}, max {})", DEFAULT_READ_LINES, BUDGET_SEARCH.max_lines), "minimum": 1 }
                },
                "required": ["path"]
            }
        },
        {
            "name": "Glob",
            "description": format!(
                "List files by glob pattern, newest first. Returns at most `limit` entries (default {}, max {}). \
                 The pattern matches either the path relative to the search root or the bare file name, so both \
                 `src/**/*.ts` and `*.ts` work. Prefer this over `find`/`ls` in Bash.",
                GLOB_DEFAULT_LIMIT, GLOB_MAX_LIMIT
            ),
            "risk": "low",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Glob pattern, e.g. `**/*.rs`" },
                    "path": { "type": "string", "description": "Directory to search in; defaults to the workspace root. Pass it explicitly to search inside a git-ignored tree such as node_modules or dist" },
                    "limit": { "type": "integer", "description": format!("Max entries (default {}, max {})", GLOB_DEFAULT_LIMIT, GLOB_MAX_LIMIT), "minimum": 1 }
                },
                "required": ["pattern"]
            }
        },
        {
            "name": "Grep",
            "description": format!(
                "Search file contents by regex, results ordered by file modification time (newest first). \
                 Uses the system's `rg` when installed, otherwise an in-process searcher; the result shape is the same. \
                 `path` may name one file or a directory tree. \
                 Returns at most `headLimit` matches (default {}, hard budget {}KB) and cuts matching lines at \
                 {} characters. Scope with `path` and `include` rather than filtering shell `grep`/`rg` output; use \
                 `outputMode: \"filesWithMatches\"` or `\"count\"` when you only need the file list or tallies.",
                GREP_DEFAULT_HEAD_LIMIT,
                BUDGET_SEARCH.max_bytes / 1024,
                MAX_LINE_CHARS
            ),
            "risk": "low",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Rust-regex pattern matched per line" },
                    "path": { "type": "string", "description": "File or directory to search; defaults to the workspace root. Pass it explicitly to search inside a git-ignored tree such as node_modules or dist" },
                    "include": { "type": "string", "description": "Glob filter on file path or name, e.g. `*.{ts,tsx}`" },
                    "outputMode": { "type": "string", "enum": ["content", "filesWithMatches", "count"], "description": "content (default): matching lines; filesWithMatches: matching file paths; count: per-file match counts" },
                    "headLimit": { "type": "integer", "description": format!("Max matches (content) or files (other modes); default {}", GREP_DEFAULT_HEAD_LIMIT), "minimum": 1 },
                    "caseInsensitive": { "type": "boolean" }
                },
                "required": ["pattern"]
            }
        },
        {
            "name": "TodoWrite",
            "description": "Replace the current session's task checklist in display order, so the user can follow multi-step work. \
                 Send `{ todos: [...] }`; every call replaces the whole list (at most 50 items) and an empty array clears it. \
                 At most one item may be `in_progress` — later ones become `pending`; content is trimmed, must be non-empty, and is truncated at 500 characters. \
                 The owner session and turn come from the transport, so any other argument is rejected.",
            "risk": "low",
            "parameters": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "todos": {
                        "type": "array",
                        "maxItems": 50,
                        "description": "The full checklist in display order",
                        "items": {
                            "type": "object",
                            "properties": {
                                "content": { "type": "string", "minLength": 1 },
                                "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "cancelled"] },
                                "priority": { "type": "string", "enum": ["high", "medium", "low"], "description": "Defaults to medium" }
                            },
                            "required": ["content", "status"]
                        }
                    }
                },
                "required": ["todos"]
            }
        },
        {
            "name": "Write",
            "description": "Create or overwrite a file inside the workspace or the session scratch directory. Strips a pasted `[path#TAG]` header and `N:` line prefixes. Returns the post-write `tag` so a following Edit needs no extra Read.",
            "risk": "high",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["path", "content"]
            }
        },
        {
            "name": "Edit",
            "description": "Replace, insert, or delete lines in an existing file. Names positions and supplies new content only — never old_string. Required args: path, tag (4 hex from the latest Read/Grep/Write/Edit), ops. \
    Ops: `PUT N.=M:` replace inclusive lines N–M (body rows required); `PUT <N:` insert before N; `PUT >N:` insert after N; `PUT >$:` append; `CUT N.=M` delete; `REM` delete the file; `MV DEST` rename after other ops. \
    Body rows are `+` plus the final line text; a bare `+` is an empty line. Every PUT with body rows must include the trailing colon, for example `PUT 48.=48:` followed by a `+replacement` row; `PUT 48.=48` followed by `+` rows is invalid. A colonless PUT is only for a register paste such as `PUT <1 @name`. No `-old` or context rows. Ranges name only the lines being changed — a pure insert uses a gap locator, not a widened PUT that restates survivors. \
    All line numbers refer to the tagged snapshot and are 1-indexed. Re-ground on the tag returned by every successful write. After one failed Edit, classify the error: Read the live file for a stale tag or unseen lines (or retry unchanged on a complete EDIT_LINES_UNSEEN reveal), but correct syntax or range errors directly; do not guess.",
            "risk": "high",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "tag": { "type": "string", "description": "4 uppercase hex from the latest Read, Grep, Write, or Edit for this path" },
                    "ops": { "type": "string", "description": "One or more operation headers with + body rows, newline separated" }
                },
                "required": ["path", "tag", "ops"]
            }
        },
        {
            "name": "Bash",
            "description": format!(
                "Run a non-interactive shell command in the workspace. stdout keeps its first {}KB, stderr its \
                 last {}KB, and anything over budget is spilled to a file named in the truncation marker. \
                 Use Read/Glob/Grep for reading and searching instead of shell equivalents; when a shell search \
                 is genuinely needed prefer `rg` and exclude build output.",
                BUDGET_SHELL.max_bytes / 1024,
                BUDGET_SHELL_ERR.max_bytes / 1024
            ),
            "risk": "high",
            "parameters": {
                "type": "object",
                "properties": { "command": { "type": "string" } },
                "required": ["command"]
            }
        }
    ])
}

#[cfg(test)]
mod tests;
