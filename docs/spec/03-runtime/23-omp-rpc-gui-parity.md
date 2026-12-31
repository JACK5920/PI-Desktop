# OMP RPC GUI Parity

> Scope: the desktop's `rpc-ui` integration for the managed Oh My Pi (OMP)
> engine. This spec tracks the tested RPC contract and its GUI equivalents; it
> does not claim pixel- or workflow-identical parity with OMP's terminal TUI.

## Version and authority

- The current parity baseline is OMP **19.8.16**, verified with
  `omp-rpc-native-integration.test.mjs` using temporary profiles.
- The runtime negotiates the public RPC v2 protocol when offered. The pinned
  command and outbound-frame manifests in the desktop tests are the executable
  compatibility gate; update them only after checking the release source and an
  isolated native binary.
- A compatibility test does not activate or replace the user's managed engine.
  The test can run the verified installed executable with separate temporary
  data roots; it never attaches to an existing session.
- No real account, credentials, provider request, model generation, or user
  session is part of the acceptance tests.

## GUI equivalents for the 19.8.3–19.8.4 additions

| Native capability | Desktop surface | Contract and regression coverage |
| --- | --- | --- |
| Fast state (`fastModeEnabled`, `fastModeActive`, `fastModeSupported`) | Composer mode picker distinguishes the saved toggle from actual active Fast and from whether the active model supports changing it. Forced-Fast models can be turned off only when the engine reports the toggle is enabled; an unsupported toggle is disabled with an explanation. | `omp-thinking-level-refresh.test.mjs`; isolated 19.8.4 `get_state` smoke. |
| Plan mode (`planModeEnabled`) | OMP session controls show the current native state and switch it with `/plan on` or `/plan off`. The action is disabled while the native session is busy or has pending async work. | `omp-session-controls.test.mjs`; isolated 19.8.4 state-change test verifies both directions without a model request. |
| Extended context, computer use, dictation, advisor status (`extendedContextEnabled`, `computerActive`, `dictationAvailable`, `advisorEnabled`, `advisors`) | Session controls display the engine-reported availability/active state; the composer dictation control is disabled when OMP explicitly reports dictation unavailable. Unknown fields remain unknown rather than being guessed. | `omp-session-controls.test.mjs`; isolated 19.8.4 `get_state` field/type checks. |
| Advisor catch-up events | OMP RPC status surface displays the bounded reviewer names on `advisor_catchup_start` and clears the catch-up status on `advisor_catchup_end`. | `omp-extension-state.test.mjs`; 19.8.4 frame parity manifest. |
| Tool-approval correlation and plan path (`toolCallId`, `parentToolCallId`, `planFilePath`) | Approval prompt shows the native tool-call IDs (including a parent Eval/Bash call when present); plan-approval path is bounded, displayed, and can be copied for review. | `omp-rpc-native-integration.test.mjs`; approval-dialog source regression. |
| Local handoff (`handoff { local: true }`) | Session controls request OMP's no-model local handoff and show the engine-provided saved path; an empty session reports that no artifact was created. | Isolated 19.8.4 handoff RPC check; verifies no model POST or `agent_start`. |
| Long pasted text | OMP's terminal paste setting defaults to 2,000 lines (0 disables auto-file) and writes a `local://` file. Desktop keeps its existing user-configurable large-paste threshold (default 600 Unicode code points): Composer stores the text in the owning session's pasted-file scratch area and submits its file reference/path to the selected engine. This is a GUI-equivalent file handoff, not the same threshold or `local://` representation; the user's global paste setting is not overwritten. | Composer paste/attachment tests and OMP prompt-attachment routing. |

## Historical additions retained from 19.4.1

| Native capability | Desktop surface | Contract and regression coverage |
| --- | --- | --- |
| `get_model_picker` | Composer model selector; an `@role` query asks OMP for its native role ranking and displays the role and role-specific effort. Selecting a row sends the native provider/model plus role and thinking-level fields. | `omp-thinking-level-refresh.test.mjs`; isolated profile-backed quick-role RPC smoke. |
| `abort_and_deliver_queue` | OMP session controls, visible only while work is active and steering/follow-up text is queued. OMP remains the authority for abort/delivery outcome. | `omp-session-controls.test.mjs`; isolated empty-queue response check. |
| `resume` | OMP session controls for a non-running OMP session with native messages. The action is sent to OMP; errors such as an empty/non-resumable session remain engine responses. | `omp-session-controls.test.mjs`; isolated empty-session rejection check. |
| Retry fallback events | Show source, target and reason while switching. Success replaces the running row with a quiet three-second toast. Identical visible success/info messages do not restart the timer. | `omp-notifications-user-path.test.mjs`; `omp-rpc-frame-parity.test.mjs`. |
| Agent-loop failure metadata | The transcript marks an OMP `errorFromAgentLoop` completion as a non-retriable agent-loop error, distinct from a provider transport/request failure. | `omp-rpc-native-integration.test.mjs`. |
| Subagent wait/retry/model metadata | Main conversation cards and the details panel distinguish waiting, retry delay/failure, resolved model, and fallback-model use when OMP supplies those progress fields. | `omp-subagent-progress.test.mjs`, `omp-subagent-turn-group.test.mjs`, `omp-subagent-roster.test.mjs`. |
| New OMP conversation | For local sessions with an ID, the model chip shares the toolbar’s initial `get_state` and synchronizes the model, effort and modes without opening the menu. Ignore stale replies and unavailable selections. Full catalog discovery stays on demand; viewing a session never chooses a model for the next one. | `omp-notifications-user-path.test.mjs`. |
| Custom model replacement | After a service refresh, a missing saved ID requires a new choice, never a silent provider switch. Check managed IDs before spawn. A failed chat can discover models via the settings catalog without sending messages; only an explicit pick replaces the launch and restore identity. Retry suppression is bounded to one minute per failed session and clears on catalog changes. Repeated generated YAML content uses one backup; listing services never retires YAML. | `omp-custom-model.test.mjs`, `omp-rpc-native-integration.test.mjs`, `omp-notifications-user-path.test.mjs`. |
| Configuration/advisor events | Advisor cost and yield are silent. A bare configuration change does not imply an error. Only nonempty warning details produce a bounded, dismissible session warning. No raw event is persisted. | `omp-notifications-user-path.test.mjs`; `omp-extension-state.test.mjs`. |
| Status lifetimes | Clear catch-up, compaction, retry and fallback on their own end, local stop or durable settlement, not on a pause. Keep approvals and plugin status keys independent. Subagent cards and capture-scoped dictation previews own their progress. Live end clears phase and transcript. Switching sessions or losing the process removes stale UI; late capture replies cannot restore it. | `omp-notifications-user-path.test.mjs`. |
| Thinking-block duration | OMP reasoning block durations are accumulated per assistant message and turn, then shown as a localized “Thought for …” transcript badge. Reply duration remains separate; no duration is inferred when OMP omits it. | `omp-rpc-native-integration.test.mjs`; `omp-transcript-sync` coverage; `transcript-summary.test.mjs`. |
| `toolInterceptor` profile settings | OMP profile settings expose the native enable/engine-default selection and ordered rule JSON editor. The main process validates matchers, regex flags, thresholds, rule limits and 19.4.1 path-scoped rule containers before writing the managed profile overlay. OMP still owns interception order and approval semantics. | `omp-profile-settings.test.mjs`; isolated 19.4.1 RPC startup with a scoped rule overlay. |
| xAI prompt-cache session header | A custom OMP model gets `compat.promptCacheSessionHeader: x-grok-conv-id` only when its supported OpenAI API style targets the exact `api.x.ai` host. Existing app-managed xAI custom models receive the same idempotent upgrade before an OMP process reads their catalog. Other providers and API styles are unchanged. | `omp-custom-model.test.mjs`; model profile serialization and migration regression. |
| `clear_context` | Dedicated OMP session action with explicit destructive confirmation. It is disabled while the native session is busy, sends the native command through a narrow main-process route, verifies the newly appended reset boundary is on the active branch, then replaces the PI transcript from OMP's post-clear `get_messages` snapshot. A durable intent journal replays the Host mirror replacement after interruption; the native session ID, title, model, settings, and older native tree remain intact. Queued inputs are reported as dropped. The command remains excluded from the generic renderer RPC allowlist. | `omp-session-controls.test.mjs`, command-parity checks, and isolated OMP 19.4.1 native clear/recovery tests. |

## OMP 19.8.14 RPC-UI additions retained in the 19.8.16 baseline

| Native capability | Desktop surface | Contract and regression coverage |
| --- | --- | --- |
| Loop status (`get_state.loop`, `loop_updated`) | The composer shows a compact, session-scoped waiting/running/paused indicator; the session inspector refreshes the same state and shows native iteration or duration limits when present. No prompt or shell-condition text is surfaced. | `omp-session-controls.test.mjs`, `omp-rpc-frame-parity.test.mjs`, and the isolated 19.8.14 `get_state` smoke. |
| Dictation microphone meter (`dictation_levels`) | The composer meter accepts only finite 0–1 levels for the active `captureId`; stale capture frames are ignored and level state clears at capture end or process exit. OMP still owns audio capture and transcription. | Dictation-level normalization regression and the 19.8.14 frame manifest; physical-device acceptance remains separate. |
| Direct RPC Bash `artifactId` | When OMP returns a numeric saved-output ID, the session inspector opens `local://<id>.log` through the existing session-owned resolver. If OMP reports `artifactElidedBytes`, the UI labels the file as a bounded sample instead of claiming it is lossless. Invalid IDs, cross-session files, and unsafe paths remain rejected. | `omp-session-controls.test.mjs`, `omp-local-spill-ref.test.mjs`, and isolated large-output RPC Bash smoke. |

`todo_updated` is not part of the OMP 19.8.14–19.8.16 public RPC contract. Native todo
changes are reflected by the `set_todos` command's `data.todoPhases` response,
the existing todo tool result, and a subsequent `get_state.todoPhases` snapshot;
the desktop does not claim an unsolicited todo-update event.

The `omp-rpc-command-parity.test.mjs` manifest contains the 78 public commands
verified for 19.8.16. Upstream `rpc-types.ts` is byte-identical across
19.8.14–19.8.16: command and outbound-frame **kinds** are unchanged. The
manifest checks that each command is accounted for by the explicit IPC
allowlist, internal routing, or an explicitly documented unsupported boundary;
it also verifies `clear_context` is only available through its dedicated
transactional session action. The manifest is not
permission to expose arbitrary RPC or file access to the renderer. Commands
without a dedicated visible control remain limited to existing purpose-built
surfaces, internal runtime flows, or an explicit unsupported response; do not
add a silent fallback to PI Agent Runtime or PI Host tools.

## OMP 19.8.15 RPC-UI changes

| Native capability | Desktop surface | Contract and regression coverage |
| --- | --- | --- |
| `/reload` extension hot reload | The native slash-command picker exposes OMP's command and submits it through the existing RPC prompt path. OMP reloads its extension sources in the existing RPC process and publishes the refreshed command catalog through `available_commands_update`; no PI-side reload implementation or session restart is needed. | `omp-rpc-native-integration.test.mjs` adds a temporary profile extension after RPC startup, invokes `/reload`, verifies the extension command appears in the live catalog, asserts the same session ID and child PID, and confirms no model turn starts. |
| BTW Tern actions (`btw.ternActions`) | Not exposed in PI-Desktop. OMP enables these only when `sideTernExe()` detects the Tern host and the setting is enabled; PI-Desktop is not a Tern host and has no equivalent action target. | Source audit of `rpc-btw.ts`; recorded as Tern-host-only rather than adding an ineffective desktop setting. |

No new public RPC command, frame, or desktop adapter is required for 19.8.15.

## OMP 19.8.16 cache reporting

The optional `usage.cacheReadMissing` field changes the meaning of a counter,
not the RPC command set. When true, ignore both `cacheRead` and
`cacheReadTokens` even if the wire value is zero. Live assistant messages and
restored snapshots use the same mapping. The latest-request inspector omits
unreported reads and hit rate; a reported zero with positive prompt input
still gives 0%. A turn with incomplete counts shows `—` or, if its known
subtotal is positive, `≥ N`. Preserve reported totals, writes and valid costs.
Never infer missing reads from an unmarked zero in old history.

Command/frame parity and isolated native integration tests are pinned to
19.8.16. Cache cases use controlled RPC fixtures, not a real provider.

## Invariants

- OMP owns its model catalog, session history, extension execution, tools,
  authentication and permission semantics. PI renders the interaction and
  mirrors visible events; it does not execute OMP requests through a different
  engine.
- `@role` selection must preserve native role identity and `auto` effort. A
  successful `set_model` stays successful if the subsequent capability/state
  refresh fails; stale reasoning options are cleared and the UI reports the
  refresh failure without claiming the model switch was rejected.
- Session queue and resume actions are explicit user actions. The GUI must not
  infer success from issuing a command; it uses OMP's response and keeps the
  session transcript and queue semantics native.
- OMP agent-loop errors are not mislabeled as provider errors. Retry fallback
  and subagent status displays are projections of OMP events/progress only;
  missing fields must not be invented.
- Event status and model strings are bounded before display. Session change or
  RPC process exit clears transient state.

## TUI-only and not claimed as GUI parity

The desktop does not embed a terminal or emulate arbitrary terminal output.
Raw TUI key handling, terminal-size-dependent layout, terminal-only widgets,
and flows that have no public RPC representation are outside this parity
contract. They must be called limitations, not reported as completed because
a similarly named command is forwarded. If a later OMP release adds a public
RPC method, update the command/frame manifest, classify its semantics, add a
purpose-fit GUI surface or a visible unsupported response, and validate it
against an isolated binary before claiming support.

## Acceptance

For an OMP release update:

1. Compare the upstream RPC type/command/frame contract to the pinned test
   manifests; document additions, removals and semantic changes.
2. Run command, frame, event-adapter, session-control, model-picker, extension,
   subagent and transcript regression tests.
3. When the matching executable is available, use a temporary profile and
   data directory to exercise protocol negotiation, state/model reads, the
   new or changed RPC commands, extension events and error shapes. Do not use
   the active managed profile or issue a real model request.
4. Run i18n validation, desktop typecheck, desktop build, and `git diff
   --check`; record the binary version and hash separately from the active
   managed engine version.

## Explicit 19.8.14 RPC limits

- The 19.8.14 public RPC `prompt` accepts text and `images`; it has no audio
  attachment field. OMP's WAV/MP3 prompt attachments for supported models are
  not expressible through this RPC command. Desktop live voice and dictation
  remain separate RPC capabilities; they do not imply audio-file attachment
  parity.
- Antigravity CLI login emits the authorization URL after the risk prompt, but
  OMP 19.8.14 then rejects the provider flow because it requires secret input
  that RPC mode does not support. The GUI preserves the URL/error events and
  does not claim that this provider can complete login through RPC. This is an
  engine protocol limitation, not a missing renderer input widget.
- OMP's terminal renderer, keyboard handling, standalone `<omp-tool-view>`,
  and any audio or paste flow unavailable in public RPC remain outside GUI
  parity. Equivalent desktop workflows must be documented as such, not as
  identical TUI behavior.
