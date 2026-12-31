# Review acceptance record

Windows x64, 2026-12-31. Baseline `e554e88e1b`, handoff `6a04f1ecba`, code and harness through `547a14cc30`. The product build is 0.23.3. This local record does not certify installers or a remote workflow run. [Coverage](./08-coverage-baseline.md) and [clean install limits](./09-clean-install-smoke.md) use different fixtures.

## Engineering checks

- A1–A3: verify actual installed Pi patches, version and CSP. Check the archive before uploading, not just build inputs. Text hygiene, the two policy mirrors and architecture checks run independently. A missing explicit base fails. Ratchet against both current ceilings and the Git base. New or modified exemptions need a reason and frozen ceiling. Electron main must not depend on renderer code.
- B1–B4: the JEV filter reaches five Vitest cases including the split runtime case. Read split Rust dispatch, handshake and read-window sources. OMP IPC rejects malformed field containers, narrows agent IDs and traverses native trees iteratively; a 12,000-level fixture, cycle and stale entry are covered. The renderer does not own the native tree.
- C1–C3: both runtime classes retain their original public keys; TypeScript rejects extra or missing keys. The runtime owns the live state; each extracted module consumes a narrower view. Plugin dispatch still checks the allowlist, permissions and ownership. The interface, file and system service factories share that same owner. Sidebar pointer capture, cancellation and keyboard width handling move to a hook, not a new window or independent width store.
- D1–D2: the nightly workflow names render and disclosure separately and saves synthetic Host timing. No real session data is required. The old empty install fixture was removed; no runtime profile was migrated.

## Local user paths

D = `apps/desktop/test/`; E = `scripts/e2e-*.mjs`. A test of a state transition or a source contract does not prove a real click path.

| Path | Evidence and limits |
| --- | --- |
| M01 References | E selection-reference-workflow: Chromium selection, preview, keyboard clear and parent draft preservation. |
| M02 Side chat | Same fixture: three child forks and sends, including an unanchored question; parent stays selected. D side-chat-lifecycle and side-chat-store cover lifecycle and stale completion. No real provider. |
| M03 Historical editing | D omp-rpc-native-integration with isolated OMP 19.8.16: durable sibling edit, fork restart, clear-context mirror recovery. Stale identities tested separately; not a manual IME test. |
| M04 Session switching | D persistence-outbox and session-switch-performance plus E transcript-cache and transcript-render: bounded reads, restoration, long history and recovery. Not a stopwatch test in the user's running session. |
| M05 Model changes | E composer-model-selection: new default on switch, preserve same-model override. D engine and model recovery fixtures, not live provider availability. |
| M06 Subagents | D omp-subagent-conclusion-view and omp-subagent-transcript-refresh, plus archive and roster tests. No manual large-report readability sign-off. |
| M07 Mini mode | D mini-window-mode: saved dimensions, invalid values, work-area clamping and restore. No physical multi-monitor restart. |
| M08 Plugins | E plugin-projects through an isolated process and real Host; D plugin-dispatch-boundary and plugin-permission-review. No marketplace update or interactive trusted-extension run. |
| M09 Migration | E storage-migration: synthetic source backups, offline CLI and reopened records. Rust migration suite also ran. No user profile opened. |
| M10 Update | D auto-update, installed patch checks, built HTML and synthetic ASAR tests. No download, live installation or upgrade. |

## Performance sample, not a guarantee

- `node scripts/perf-session-read.mjs --lock-timing --json` with a debug Host: 3 serial warmups per size and one concurrent warmup batch excluded. P95 for 12 reads at 20/150/400 messages was 3.43/12.82/16.72 ms. Four sessions × 12 rounds yielded 48 requests, P95 27.33 ms. P95 wait/read/decoration/total inside the handler: 8.99/5.78/0.66/14.27 ms. Do not add separate percentiles. Read includes parsing; transport is measured only end to end. Preserve lock semantics; transfer the reply without cloning and log after releasing the lock.
- E transcript-render: in the Windows offscreen fixture, mount to settled DOM took 182.6 ms; 11 switches averaged 139.1 ms. The 10,784-message case mounted 61 rows with no old-body reads or unchanged group renders on warmed deltas. These timings include frame waits, not full startup or time to first pixel. Hidden window throttling distorts results; do not compare display modes as product speedups.
- The instrumented scanner initially failed its existing 10 ms P95 limit for 30,000 characters. Bounded identifier runs preserve marker detection and scan accounting. Final P95 for 30,000 and 100,000 characters: 0.18 and 0.68 ms. Disclosure checks ran offscreen; reduced-motion settings skipped three animation-specific scenarios.
