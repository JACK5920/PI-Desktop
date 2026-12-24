//! Bounded foreground Bash capture. Keep metadata out of bytes handed to
//! output notifications, spilled to scratch, or selected for the preview.
use std::collections::VecDeque;
use std::path::Path;

use super::{
    clip_head, truncate_with_spill, Direction, OutputBudget, Utf8Decoder, CAPTURE_MAX_BYTES,
    CAPTURE_MAX_LINES, INTERNAL_RUNNER_ERROR_PREFIX,
};

pub(super) struct CapturedOutput {
    budget: OutputBudget,
    decoder: Utf8Decoder,
    bytes: VecDeque<u8>,
    newlines: usize,
    omitted_bytes: u64,
    omitted_newlines: u64,
    omitted_partial_line: bool,
    runner_failed: bool,
}

fn runner_error(text: &str) -> Option<(&str, &str)> {
    text.split_once(INTERNAL_RUNNER_ERROR_PREFIX)?
        .1
        .lines()
        .next()?
        .split_once('\t')
}

impl CapturedOutput {
    pub(super) fn new(budget: OutputBudget) -> Self {
        Self {
            budget,
            decoder: Utf8Decoder::default(),
            bytes: VecDeque::new(),
            newlines: 0,
            omitted_bytes: 0,
            omitted_newlines: 0,
            omitted_partial_line: false,
            runner_failed: false,
        }
    }

    pub(super) fn push(&mut self, bytes: &[u8]) -> String {
        let decoded = self.decoder.push(bytes);
        self.retain(&decoded);
        decoded
    }

    pub(super) fn finish(&mut self) -> String {
        let decoded = self.decoder.finish();
        self.retain(&decoded);
        decoded
    }

    fn text(&mut self) -> &str {
        std::str::from_utf8(self.bytes.make_contiguous()).expect("capture retains decoded UTF-8")
    }

    fn retain(&mut self, mut text: &str) {
        if text.is_empty() {
            return;
        }
        // Probe the original capture prefix for host-runner failures before
        // rolling stderr. Pin the prefix only for that short internal error;
        // ordinary stderr remains a bounded rolling tail.
        if self.omitted_bytes == 0 {
            let mut head = if self.newlines == CAPTURE_MAX_LINES {
                ""
            } else {
                clip_head(text, CAPTURE_MAX_BYTES - self.bytes.len())
            };
            for (index, _) in head.match_indices('\n') {
                self.newlines += 1;
                if self.newlines == CAPTURE_MAX_LINES {
                    head = &head[..=index];
                    break;
                }
            }
            self.bytes.extend(head.as_bytes());
            text = &text[head.len()..];
            if text.is_empty() {
                return;
            }
            if self.budget.direction == Direction::Tail {
                self.runner_failed = runner_error(self.text()).is_some();
            }
        }
        if self.budget.direction == Direction::Head || self.runner_failed {
            self.omitted_bytes = self.omitted_bytes.saturating_add(text.len() as u64);
            self.omitted_newlines = self
                .omitted_newlines
                .saturating_add(text.matches('\n').count() as u64);
            self.omitted_partial_line = !text.ends_with('\n');
            return;
        }

        // Evict before appending. Only scan incoming/discarded bytes, keeping
        // the memory ceiling and UTF-8 boundary without shifting a whole log.
        self.newlines += text.matches('\n').count();
        let mut len = self.bytes.len() + text.len();
        let max_newlines = CAPTURE_MAX_LINES - usize::from(!text.ends_with('\n'));
        let mut discard = 0;
        for &byte in self.bytes.iter().chain(text.as_bytes()) {
            if len <= CAPTURE_MAX_BYTES && self.newlines <= max_newlines && byte & 0xc0 != 0x80 {
                break;
            }
            discard += 1;
            len -= 1;
            self.omitted_partial_line = byte != b'\n';
            if byte == b'\n' {
                self.newlines -= 1;
                self.omitted_newlines = self.omitted_newlines.saturating_add(1);
            }
        }
        self.omitted_bytes = self.omitted_bytes.saturating_add(discard as u64);
        let buffered = discard.min(self.bytes.len());
        self.bytes.drain(..buffered);
        self.bytes.extend(&text.as_bytes()[discard - buffered..]);
    }

    pub(super) fn snapshot(&mut self) -> (String, bool) {
        (self.text().to_owned(), self.omitted_bytes > 0)
    }

    pub(super) fn preview(
        mut self,
        scratch: Option<&Path>,
        label: &str,
    ) -> Result<(String, bool), (String, String)> {
        let budget = self.budget;
        if budget.direction == Direction::Tail && (self.omitted_bytes == 0 || self.runner_failed) {
            if let Some((code, message)) = runner_error(self.text()) {
                return Err((code.to_owned(), message.to_owned()));
            }
        }
        let omission = (self.omitted_bytes > 0).then(|| {
            let end = match budget.direction {
                Direction::Head => "end",
                Direction::Tail => "start",
            };
            let bytes = self.omitted_bytes;
            let lines = self.omitted_newlines + u64::from(self.omitted_partial_line);
            let byte_unit = if bytes == 1 { "byte" } else { "bytes" };
            let line_unit = if lines == 1 { "line" } else { "lines" };
            format!(
                "Capture output exceeded {}KB or {} lines; omitted {bytes} {byte_unit} from the {end} ({lines} {line_unit} affected).",
                CAPTURE_MAX_BYTES / 1024, CAPTURE_MAX_LINES,
            )
        });
        Ok(truncate_with_spill(
            self.text(),
            budget,
            scratch,
            label,
            omission.as_deref(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::{clip_tail, BUDGET_SHELL, BUDGET_SHELL_ERR};

    fn capture(text: &str) -> CapturedOutput {
        let mut stream = CapturedOutput::new(BUDGET_SHELL_ERR);
        for chunk in text.as_bytes().chunks(8192) {
            stream.push(chunk);
        }
        stream.finish();
        stream
    }

    #[test]
    fn stderr_spill_is_an_actual_tail_and_reports_the_discarded_prefix() {
        let marker = "FINAL_ERROR";
        for size in [200 * 1024, CAPTURE_MAX_BYTES, CAPTURE_MAX_BYTES + 1] {
            let raw = "x".repeat(size - marker.len()) + marker;
            let dir = tempfile::tempdir().unwrap();
            let (preview, cut) = capture(&raw).preview(Some(dir.path()), "stderr").unwrap();
            assert!(cut && preview.ends_with(marker));
            assert_eq!(
                preview.contains("Full output saved"),
                size <= CAPTURE_MAX_BYTES
            );
            assert_eq!(
                preview.contains("Partial output saved"),
                size > CAPTURE_MAX_BYTES
            );
            let spill = std::fs::read_dir(dir.path().join("tool-output"))
                .unwrap()
                .next()
                .unwrap()
                .unwrap();
            let saved = std::fs::read_to_string(spill.path()).unwrap();
            assert_eq!(saved, &raw[size.saturating_sub(CAPTURE_MAX_BYTES)..]);
        }
    }

    #[test]
    fn rolling_stderr_counts_lines_and_keeps_the_last_nonempty_diagnostic() {
        let raw = "x\n".repeat(4000) + "FINAL_ERROR\n\n";
        let (preview, _) = capture(&raw).preview(None, "stderr").unwrap();
        let (marker, body) = preview.split_once("\n\n").unwrap();
        assert!(marker.contains("kept lines 2-4001 of 4002"));
        assert_eq!(body, "x\n".repeat(3999) + "FINAL_ERROR");

        let raw = "FINAL_ERROR\n".to_owned() + &" \t\r\n".repeat(4000);
        let (preview, _) = capture(&raw).preview(None, "stderr").unwrap();
        assert!(preview.contains("kept line 1 of 4001"));
        assert!(preview.ends_with("FINAL_ERROR"));
    }

    #[test]
    fn stderr_capture_reports_byte_eviction_and_keeps_utf8_suffixes() {
        let raw = "错".repeat(210_000) + "FINAL_ERROR\n";
        let mut stream = capture(&raw);
        let (snapshot, cut) = stream.snapshot();
        assert!(cut && snapshot.len() <= CAPTURE_MAX_BYTES && raw.ends_with(&snapshot));
        let (preview, cut) = stream.preview(None, "stderr").unwrap();
        assert!(cut && preview.ends_with("FINAL_ERROR"));
        assert!(preview.contains("omitted"));

        let single_line = "x".repeat(CAPTURE_MAX_BYTES + 1);
        let (preview, _) = capture(&single_line).preview(None, "stderr").unwrap();
        let body = preview.split_once("\n\n").unwrap().1;
        assert_eq!(body, clip_tail(&single_line, BUDGET_SHELL_ERR.max_bytes));
    }

    #[test]
    fn stdout_capture_still_keeps_the_head_and_accounts_for_omissions() {
        let mut captured = CapturedOutput::new(BUDGET_SHELL);
        let raw = "y".repeat(CAPTURE_MAX_BYTES + 1);
        captured.push(raw.as_bytes());
        let (text, truncated) = captured.preview(None, "stdout").unwrap();
        assert!(truncated);
        assert!(text.starts_with(&"y".repeat(1000)));
        assert!(text.contains("omitted 1 byte from the end"));
    }

    #[test]
    fn runner_failure_survives_eviction_even_when_prefix_is_split_across_reads() {
        let mut stream = CapturedOutput::new(BUDGET_SHELL_ERR);
        stream.push(b"PI_DESKTOP_RUN");
        stream.push(b"NER_ERROR\tPROCESS_RESOURCE_EXHAUSTED\tbusy\n");
        stream.push(&vec![b'x'; CAPTURE_MAX_BYTES + 1]);
        assert_eq!(
            stream.preview(None, "stderr").unwrap_err(),
            ("PROCESS_RESOURCE_EXHAUSTED".into(), "busy".into())
        );
    }
}
