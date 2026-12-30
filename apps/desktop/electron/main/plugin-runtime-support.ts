// Shared top-level helpers, constants and types used by PluginRuntime.
// Extracted from the runtime module so the class file stays focused on
// orchestration; the declarations are unchanged and keep their original order.
import { createPluginSecretsApi, type PluginSecretsHostCall } from "./plugin-secrets";

import {
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  realpathSync,
  statSync,
  rmSync,
} from "node:fs";

import type { Stats } from "node:fs";

import { open as openFile } from "node:fs/promises";

import { randomUUID } from "node:crypto";

import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { pluginNetFetch, parseFetchRedirect, type PluginFetchTransport } from "./plugin-net-fetch";

import type { LoadedSkillDocument } from "./skill-document";

import { assertLocalPluginRoot, pluginFsReadOptions, readRemotePluginFiles, type PluginRemoteFilesRead } from "./plugin-remote-files";

import { getModuleDirectory } from "./module-path";

import {
  SESSION_WRITE_GRANTS,
  describeSessionWriteProblem,
  resolveSessionScope,
  type SessionAccessScope,
  type SessionAccessVerb,
  type SessionWriteApi,
  type SessionWriteShape,
} from "./plugin-session-access";

import {
  busTopicAllowed,
  isDeniedFsPath,
  isFsPathInScope,
  isValidBusTopic,
  isValidBusTopicPattern,
  isNetSocketUrlAllowedWithGrant,
  isNetUrlAllowedWithGrant,
  matchesBusTopic,
  matchFsGlob,
  normalizeFsPath,
  parseNetDomains,
  parseSkillFrontmatter,
  PLUGIN_FS_LIST_MAX_ENTRIES,
  pluginMcpToolKey,
  pluginSkillId,
  pluginThemeId,
  pluginToolName,
  resolveFsAccess,
  resolveMcpRefs,
  isExternalThemeAssetPath,
  normalizeThemeAssetPath,
  sanitizeThemeCss,
  skillIdFromPath,
  themeAssetUrl,
  formatPluginThemeVariables,
  normalizePluginThemeVariableValues,
  validatePluginThemeVariables,
  THEME_ASSET_MAX_BYTES,
  THEME_CSS_MAX_BYTES,
  MAX_WINDOW_CORNER_RADIUS,
  WINDOW_BACKGROUND_COLOR_PATTERN,
  resolvePluginLocalizedString,
  validateManifest,
  validateMcpServer,
  type ClipboardHistoryEntry,
  type PluginActiveSession,
  type PluginCompleteInput,
  type PluginCompleteResult,
  type PluginFsMode,
  type PluginFsPolicy,
  type PluginFsRule,
  type PluginFsReadOptions,
  type PluginLlmContext,
  type PluginManifest,
  type PluginModelInfo,
  type PluginNativeNotificationInput,
  type PluginNativeNotificationResult,
  type PluginNotificationPermission,
  type PluginNetEgressGrant,
  type PluginProviderOAuthEvent,
  type PluginProviderOAuthPrompt,
  type PluginProviderOAuthRequest,
  type PluginProviderContrib,
  type PluginRevealViewInput,
  type PluginProjectInfo,
  type PluginServiceContrib,
  type PluginSettingContrib,
  type PluginComposerTransformInput,
  type PluginComposerSuggestInput,
  type PluginComposerSuggestResult,
  type PluginComposerClearSuggestionInput,
  type PluginModelContextInput,
  PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS,
  type PluginSkillContrib,
  type PluginThemeVariableContrib,
} from "@pi-desktop/plugin-sdk";

import {
  isAllowedKeybinding,
  isReservedKeybinding,
  normalizeKeybinding,
  type PluginRendererDescriptor,
  type PluginServiceStatus,
  type PluginSettingDefinition,
  type PluginComposerTransformMeta,
  type PluginWorkspaceInfo,
  BUILTIN_SPEECH_PROTOCOL_IDS,
} from "@pi-desktop/shared";

import {
  previewFile,
  resolveRealPathForCreateWithinRoot,
  resolveRealPathWithinRoot,
  resolveWithinRoot,
} from "@pi-desktop/host-runtime";

import { pluginChildEnv } from "./child-process-env";

import {
  readThemeAssetBytes,
  resolveAbsoluteThemeAssetPath,
  resolvePackageThemeAssetPath,
  themeAssetGroupWithinBudget,
} from "./plugin-theme-assets.js";

import { desktopDataDir } from "./data-paths";

import { McpServerClient, type McpServerClientOptions } from "./plugin-mcp";

import { PluginToolInvocations, type PluginToolInvocation } from "./plugin-tool-invocations";

import { pluginWorkspaceForCall, pluginWorkspacePath } from "./plugin-workspace-context";

import { McpCallRegistry } from "./mcp-call-registry";

import {
  RendererCallRelay,
  rendererDescriptorFor,
  resolveRendererSourcePath,
} from "./plugin-renderer-extension";

import { DevPluginWatcher, type DevPluginWatcherDeps } from "./plugin-watcher";

import { parseAllowedExternalUrl } from "./safe-open-external";

import { managedPresentationEvent } from "./plugin-managed-events";

import type { PluginAppearance } from "../shared/plugin-panel-chrome";

import type { McpControlController, McpControlInvokeInput } from "./mcp-control";

import {
  PluginSocketError,
  type PluginSocketEvent,
  type PluginWebSocketRegistry,
} from "./plugin-websocket";

import {
  PluginShortcutError,
  type PluginShortcutEntry,
  type PluginShortcutRegistry,
} from "./plugin-shortcut-registry";

import { repairImportedExtensionWrapper } from "./imported-plugin-wrapper";

import {
  migrateLegacyPromptEnhancementSettings,
  PROMPT_ENHANCEMENT_PLUGIN_ID,
  type LegacyPromptEnhancementSettings,
} from "./plugin-prompt-enhancement-migration";

import type {
  ComposerSuggestionOffer,
  ComposerSuggestionOutcome,
} from "./services/composer-suggestion";

export type RegisteredCommand = {
  id: string;
  title: string;
  category?: string;
  keywords?: string[];
  pluginId: string;
  run: () => Promise<void>;
};

export type RegisteredPluginTool = {
  fullName: string;
  pluginId: string;
  name: string;
  description: string;
  risk?: string;
  schema?: unknown;
  /**
   * Action names that may run in Plan or Goal mode. Omitted or empty
   * means the tool is hidden from the model in those modes (ADR 0211).
   */
  planSafeActions?: readonly string[];
  execute: (
    args: unknown,
    ctx?: {
      sessionId?: string;
      /**
       * Runtime turn identity for this tool call. Matches the `turnId` the host
       * reports through `session:turnEnded`, so a plugin can scope resources
       * (overlays, caches, helper sessions) to one host turn.
       */
      turnId?: string;
      signal?: AbortSignal;
      mode?: "agent" | "plan" | "goal";
      modelKey?: string;
      thinkingLevel?: string;
    },
  ) => Promise<unknown>;
};

/**
 * A skill document a plugin taught the agent (spec 07 §3). Only the metadata
 * travels into the system prompt; the body is loaded on demand by the model.
 */
/**
 * One ExtensionAPI module a plugin contributes (spec 07-plugins/16). The
 * module runs inside the agent sidecar; this record only says where it is
 * and which plugin owns it.
 */
export type RegisteredAgentExtension = {
  /** Realpath of the module; stable identity for the sidecar and diagnostics. */
  id: string;
  pluginId: string;
  pluginName: string;
  /** Absolute module path inside the plugin directory. */
  entry: string;
  root: string;
};

export type RegisteredPluginSkill = {
  /** `<pluginId>/<skillId>` — what the model passes to the Skill tool. */
  id: string;
  pluginId: string;
  skillId: string;
  name: string;
  description: string;
  /** Absolute path to the skill document inside the plugin directory. */
  path: string;
  bytes: number;
};

/**
 * A theme a plugin contributed (spec 07 §3). The CSS is read and sanitized once
 * at load time; the renderer injects the stored text verbatim.
 */
export type RegisteredPluginTheme = {
  /** `plugin:<pluginId>:<themeId>` — the value stored in `AppSettings.theme`. */
  id: string;
  pluginId: string;
  themeId: string;
  label: string;
  /** Palette the overrides layer on; drives `data-theme` in the renderer. */
  base: "light" | "dark";
  css: string;
  /** Host-generated declarations from manifest-validated variable values. */
  variablesCss?: string;
  /**
   * Native window background while this theme is selected, per resolved
   * palette. Absent unless the plugin declared it and holds
   * `ui.window.appearance` (ADR 0248).
   */
  windowBackground?: { light?: string; dark?: string };
  windowCornerRadius?: number;
};

export type PluginPanelRequest = {
  pluginId: string;
  title: string;
  width: number;
  height: number;
  htmlPath: string;
  locale?: string;
  theme?: "light" | "dark";
  /**
   * `"panel"` (default) keeps the 26px host drag band and its capsule.
   * `"widget"` is the transparent floating placement: no band, no capsule, a
   * whole-window drag map, and a host context menu instead of the capsule.
   */
  shape?: "panel" | "widget";
  /** Floating widget placement only: keep the surface above other windows. */
  alwaysOnTop?: boolean;
  /** Overrides the per-shape default: panels are resizable, widgets are not. */
  resizable?: boolean;
  /** The plugin's egress allowlist; the panel session is confined to it. */
  netDomains?: readonly string[];
  /** The install-time `net.anyHost` grant lifts the panel's allowlist too. */
  netAnyHost?: boolean;
  /** Allows the isolated panel to request microphone audio, never camera access. */
  allowMicrophone?: boolean;
  /** Development panels show the host drag-band reminder in their chrome. */
  development?: boolean;
};

export type PluginPanelBridgeContext = {
  /** Absolute path recorded by the panel preload for a real drop gesture. */
  droppedPath?: string;
};

/** Transport to one plugin host process (ADR 0008). */
export type PluginProcessHandle = {
  postMessage: (message: unknown) => void;
  onMessage: (handler: (message: any) => void) => void;
  onExit: (handler: (code: number) => void) => void;
  onLog?: (handler: (level: string, message: string) => void) => void;
  kill: () => void;
};

export type PluginProcessSpawner = (options: {
  pluginId: string;
  entry: string;
  pluginPath: string;
}) => PluginProcessHandle | Promise<PluginProcessHandle>;

/** One file access the plugin asked for and the manifest does not cover. */
export type PluginFsConsentRequest = {
  pluginId: string;
  pluginName: string;
  mode: PluginFsMode;
  /** Root-relative path, as the user would recognize it. */
  path: string;
  /** Absolute path, for the dialog's detail line. */
  fullPath: string;
  /** Set when the plugin tripped the delete rate brake rather than the scope. */
  reason?: "scope" | "rate";
};

/**
 * `session` grants the containing directory for the rest of the run.
 * A delete is never offered anything more durable than that.
 */
export type PluginFsConsentAnswer = "once" | "session" | "deny";

/** One dangerous desktop operation a plugin asked the host to run. */
export type PluginDesktopConsentRequest = {
  pluginId: string;
  pluginName: string;
  /** Operation id from the shared controller catalog, e.g. `session/delete`. */
  operation: string;
  /** Catalog description of the operation, for the dialog. */
  description: string;
  /** Positional arguments as the plugin supplied them (secret-stripped later). */
  args: unknown[];
};

export type PluginHostServices = {
  getWorkspacePath: () => string | null;
  /**
   * The workspace plus the project group behind it, when the caller can supply
   * it. Additive: `workspace.get` falls back to `getWorkspacePath` alone.
   */
  getWorkspaceInfo?: (workspacePath?: string | null) => PluginWorkspaceInfo | null;
  /** Durable project metadata only; unavailable hosts resolve to an empty list. */
  listProjects?: () => Promise<PluginProjectInfo[]>;
  /**
   * The project the tool session behind this call belongs to, when the host
   * tracks one. Additive: an fs call falls back to `getWorkspacePath` -- the
   * visible workspace -- for a panel call or an unknown session.
   */
  getWorkspacePathForSession?: (sessionId: string) => string | null;
  readRemoteWorkspaceFiles?: PluginRemoteFilesRead;
  /** The set of `contributes.agentExtensions` modules changed (load/unload). */
  agentExtensionsChanged?: () => void;
  getLocale?: () => string;
  getAppVersion?: () => string;
  /** Legacy host-owned prompt enhancement settings, used only for one-time migration. */
  getLegacyPromptEnhancementSettings?: () =>
    | LegacyPromptEnhancementSettings
    | null
    | undefined
    | Promise<LegacyPromptEnhancementSettings | null | undefined>;
  /**
   * The appearance the host is currently showing (palette, language, active
   * plugin theme). Panels and plugin processes read it through `app.getAppearance`;
   * the host broadcasts `appearance:changed` to open panels, docked views, and
   * loaded plugin processes when it changes (ADR 0280). Workspace switches push
   * `workspace:changed` the same way.
   */
  getAppearance?: () => PluginAppearance;
  /**
   * Persist and apply `AppSettings.theme`. Used by `pi.app.setTheme` so a
   * plugin panel can switch the shell theme without opening Settings.
   */
  setThemePreference?: (theme: string) => Promise<void>;
  /**
   * Broadcast that this plugin's contributed themes changed (runtime upsert /
   * remove). Host should notify the renderer and refresh panel appearance.
   */
  onPluginThemesChanged?: (pluginId: string) => void;
  showToast: (message: string, level?: "info" | "warn" | "error") => void;
  notify: (input: { title: string; body?: string }) => void;
  getNotificationPermission: () => PluginNotificationPermission | Promise<PluginNotificationPermission>;
  requestNotificationPermission: () => Promise<PluginNotificationPermission>;
  showNativeNotification: (
    input: PluginNativeNotificationInput,
  ) => Promise<PluginNativeNotificationResult>;
  openExternal: (url: string) => Promise<void>;
  /** Host-rendered prompts for an active provider OAuth login. */
  providerOAuthPrompt?: (
    pluginId: string,
    loginId: string,
    input: PluginProviderOAuthPrompt,
  ) => Promise<string>;
  /** Host-rendered, non-secret progress for an active provider OAuth login. */
  providerOAuthNotify?: (
    pluginId: string,
    loginId: string,
    event: PluginProviderOAuthEvent,
  ) => Promise<void>;
  /** Open one already-authorized file with the OS-associated application. */
  openPath: (fullPath: string) => Promise<void>;
  /** Open one already-authorized HTML file in the bundled work-panel Browser. */
  openInBrowser?: (fullPath: string) => Promise<void>;
  /** Reveal one already-authorized file in the OS file manager. */
  revealPath?: (fullPath: string) => Promise<void>;
  readClipboard: () => Promise<string>;
  writeClipboard: (text: string) => Promise<void>;
  readClipboardHistory: () => Promise<ClipboardHistoryEntry[]>;
  openPanel: (request: PluginPanelRequest) => Promise<void>;
  closePanel: (pluginId: string) => Promise<void>;
  /** Single-hop transport; the runtime owns redirect and timeout policy. */
  fetch?: PluginFetchTransport;
  /** The reviewed desktop operation controller shared with MCP. */
  desktopControl?: McpControlController;
  /**
   * Blocking, native consent for a plugin-originated dangerous desktop
   * operation (session delete, permission-mode change, tool approval). The
   * controller's `confirm` flag is only the caller's acknowledgement; the
   * user decides here. Without this service every dangerous operation from a
   * plugin is refused, which is the safe default for a headless host.
   */
  confirmDesktopControl?: (request: PluginDesktopConsentRequest) => Promise<boolean>;
  audit?: (entry: Record<string, unknown>) => void;
  /**
   * Blocking, native consent for a file access the manifest did not declare.
   * Without it every out-of-scope access is refused, which is the safe default
   * for a headless host.
   */
  confirmFsAccess?: (request: PluginFsConsentRequest) => Promise<PluginFsConsentAnswer>;
  /**
   * Move a path to the OS trash. Deletion is the one file operation that is
   * recoverable if we route it here, so the host supplies the trash rather than
   * the runtime calling `rm` — no quarantine copy of the user's data anywhere.
   */
  trashItem?: (fullPath: string) => Promise<void>;
  /**
   * Native directory picker backing the `userSelected` root: unlimited reach,
   * zero standing power, because the user points at the directory themselves.
   */
  pickDirectory?: (request: {
    pluginId: string;
    pluginName: string;
  }) => Promise<string | null>;
  /**
   * Absolute paths refused under every root, scope and grant — the app's own
   * data directory above all, which holds provider keys and the session store.
   */
  protectedPaths?: () => readonly string[];
  /** Overrides the forked host-process entry; tests point this at the source file. */
  hostEntry?: string;
  /** Overrides how a plugin host process is created; defaults to Electron utilityProcess. */
  spawnProcess?: PluginProcessSpawner;
  /**
   * Real-time sockets. Like the shortcut registry this is host-owned, so the
   * egress allowlist, the bounds and the release path are all decided in the
   * runtime rather than by plugin code.
   */
  pluginSockets?: PluginWebSocketRegistry;
  /** Transport overrides for plugin-declared MCP servers; tests inject stubs. */
  mcp?: Pick<
    McpServerClientOptions,
    "spawnImpl" | "fetchImpl" | "connectTimeoutMs" | "callTimeoutMs" | "discoveryTimeoutMs"
  >;
  /**
   * System-wide accelerators for plugins. The registry owns the platform's
   * `globalShortcut`; the runtime only routes plugin calls into it, so plugin
   * code can never register or fire another plugin's shortcut.
   */
  pluginShortcuts?: PluginShortcutRegistry;
  /** Fired when a plugin host process dies on its own (crash, OOM, hard exit). */
  onPluginCrash?: (info: {
    pluginId: string;
    name: string;
    /** Unsigned process exit code, matching the human-readable crash detail. */
    exitCode: number;
    /** Hex form for Windows hard-fault codes, when applicable. */
    exitCodeHex?: string;
  }) => void;
  /** Fired when a resident service changes supervision state. */
  onServiceChange?: (status: PluginServiceStatus) => void;
  /** Fired after a development plugin was reloaded from disk, or failed to. */
  onPluginReloaded?: (info: {
    pluginId: string;
    name: string;
    ok: boolean;
    message?: string;
  }) => Promise<void> | void;
  /** Work-panel guest + CDP, gated by `browser.cdp` in the runtime. */
  browser?: {
    reveal: (sessionId?: string) => Promise<void>;
    navigate: (
      input: { url?: string; path?: string },
      sessionId?: string,
      tabId?: string,
    ) => Promise<unknown>;
    action: (action: "back" | "forward" | "reload" | "stop", sessionId?: string, tabId?: string) => void;
    setBounds: (pluginId: string, hole: unknown) => unknown;
    setVisible: (pluginId: string, visible: boolean) => void;
    getState: (sessionId?: string, tabId?: string) => unknown;
    openExternal: (sessionId?: string, tabId?: string) => void;
    snapshot: (sessionId?: string, tabId?: string) => Promise<unknown>;
    screenshot: (
      input?: { fullPage?: boolean },
      sessionId?: string,
      tabId?: string,
    ) => Promise<unknown>;
    click: (uid: string, sessionId?: string, tabId?: string) => Promise<void>;
    fill: (uid: string, text: string, sessionId?: string, tabId?: string) => Promise<void>;
    evaluate: (expression: string, sessionId?: string, tabId?: string) => Promise<unknown>;
    console: (limit?: number, sessionId?: string, tabId?: string) => Promise<unknown>;
    cdp: (method: string, params?: unknown, sessionId?: string, tabId?: string) => Promise<unknown>;
  };
  onPluginUnload?: (pluginId: string) => void;
  listModels?: () => Promise<PluginModelInfo[]>;
  getSessionContext?: (sessionId: string, stripToolName?: string) => Promise<PluginLlmContext>;
  complete?: (input: PluginCompleteInput & {
    sessionId?: string;
    stripToolName?: string;
    signal?: AbortSignal;
  }) => Promise<PluginCompleteResult>;
  secretsHostCall?: PluginSecretsHostCall;
  session?: {
    createManaged: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    appendManaged: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    /** Bind a managed transcript's compose-time model; never touches permissions. */
    setManagedModel: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    readManagedAttachment: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    beginManagedAttachment: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    writeManagedAttachment: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    commitManagedAttachment: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    managedOwner: (sessionId: string) => Promise<string | null>;
    emitManagedEvent: (envelope: ReturnType<typeof managedPresentationEvent>) => void;
    list: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    get: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    listMessages: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    getAutoTitleContext: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    setAutoTitle: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    import: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    importBatch: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    rename: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    delete: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    appendMessage: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    replaceMessages: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    deleteMessage: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    truncateFrom: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
  };
  /**
   * The session the user is looking at, as the shell shows it. Read from the
   * host's own selection and turn maps, so a plugin never infers it.
   */
  getActiveSession?: () => PluginActiveSession | null;
  /**
   * Whether a plugin's contributions still apply to the shell's current
   * project. The same scope check every view IPC applies, so a project-scoped
   * plugin cannot read or reveal a session it is inactive in.
   */
  isPluginActiveInProject?: (pluginId: string) => boolean;
  /**
   * Ask the shell to show one of this plugin's views in a session's work panel.
   * The runtime has already resolved the view, the scope and a stale session.
   */
  revealView?: (request: {
    pluginId: string;
    viewId: string;
    sessionId: string;
    location: string | null;
  }) => Promise<void>;
  /**
   * `pi.composer.suggest`: hand one line to the shell that owns the composer.
   * The runtime already checked the permission and shaped the text; the shell
   * says whether it went on screen, because only it knows the draft.
   */
  suggestComposer?: (offer: ComposerSuggestionOffer) => Promise<ComposerSuggestionOutcome>;
  /** `pi.composer.clearSuggestion`: drop this plugin's own line. */
  clearComposerSuggestion?: (pluginId: string, sessionId?: string) => void;
  getComposerSuggestionTarget?: (pluginId: string, input: unknown) => Promise<string | null>;
  suggestComposerCandidates?: (pluginId: string, input: unknown) => Promise<PluginComposerSuggestResult>;
  project?: {
    create: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
  };
  /** Read-only completed-turn facts served by host-core's usage domain. */
  usage?: {
    listTurns: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
  };
};

export type PluginOAuthProvider = {
  pluginId: string;
  runtimeId: string;
  contributionId: string;
  providerId: string;
  name: string;
  loginLabel?: string;
  isSubscription: boolean;
};

/** Host APIs a plugin process may reach. Anything else does not exist (spec 04 §2). */
export const HOST_API_ALLOWLIST = new Set([
  "app.getVersion",
  "app.getLocale",
  "app.getAppearance",
  "app.getCapabilities",
  "app.setTheme",
  "themes.upsert",
  "themes.remove",
  "themes.list",
  "themes.setVariables",
  "plugin.getSettings",
  "plugin.setSettings",
  "plugin.getDataPath",
  "ui.revealView",
  "composer.suggest",
  "composer.clearSuggestion",
  "composer.getSuggestionTarget",
  "composer.suggestCandidates",
  "ui.openPanel",
  "ui.closePanel",
  "ui.showToast",
  "ui.notify",
  "ui.getNotificationPermission",
  "ui.requestNotificationPermission",
  "ui.showNativeNotification",
  "desktop.subscribeAgentEvents",
  "desktop.unsubscribeAgentEvents",
  "desktop.listOperations",
  "desktop.invoke",
  "workspace.get",
  "projects.list",
  "fs.readText",
  "fs.stat",
  "fs.readRange",
  "fs.readPreview",
  "fs.openDefault",
  "fs.openInBrowser",
  "fs.reveal",
  "fs.writeText",
  "fs.glob",
  "fs.list",
  "fs.remove",
  "fs.requestDirectory",
  "clipboard.readText",
  "clipboard.writeText",
  "clipboard.getHistory",
  "shell.openExternal",
  "net.fetch",
  "net.getCapabilities",
  "bus.publish",
  "bus.subscribe",
  "bus.unsubscribe",
  "browser.reveal",
  "browser.navigate",
  "browser.action",
  "browser.setBounds",
  "browser.setVisible",
  "browser.getState",
  "browser.openExternal",
  "browser.snapshot",
  "browser.screenshot",
  "browser.click",
  "browser.fill",
  "browser.evaluate",
  "browser.console",
  "net.websocket.connect",
  "net.websocket.send",
  "net.websocket.close",
  "audio.getInputDevices",
  "audio.openInput",
  "audio.closeInput",
  "audio.getCaptureState",
  "audio.onInputFrame",
  "audio.offInputFrame",
  "audio.openOutput",
  "audio.writeOutput",
  "audio.stopOutput",
  "audio.closeOutput",
  "browser.cdp",
  "models.list",
  "session.getActive",
  "session.getLlmContext",
  "session.getAutoTitleContext",
  "session.setAutoTitle",
  "session.list",
  "session.get",
  "session.listMessages",
  "secrets.get",
  "secrets.set",
  "secrets.delete",
  "session.createManaged",
  "session.appendManaged",
  "session.setManagedModel",
  "session.readManagedAttachment",
  "session.beginManagedAttachment",
  "session.writeManagedAttachment",
  "session.commitManagedAttachment",
  "session.emitManagedEvent",
  "session.import",
  "session.importBatch",
  "session.rename",
  "session.delete",
  "session.appendMessage",
  "session.replaceMessages",
  "session.deleteMessage",
  "session.truncateFrom",
  "usage.listTurns",
  "agent.complete",
  "providers.oauth.prompt",
  "providers.oauth.notify",
  "keyboard.registerGlobalShortcut",
  "keyboard.unregisterGlobalShortcut",
  "keyboard.listGlobalShortcuts",
]);

/** Load must finish (module eval + onLoad) inside this budget. */
export const PLUGIN_LOAD_TIMEOUT_MS = 15_000;

/** Lifecycle hooks time out per spec 05 §3. */
export const PLUGIN_HOOK_TIMEOUT_MS = 5_000;

/** Explicit unload permits bounded durable execution cleanup before disconnect. */
export const PLUGIN_UNLOAD_HOOK_TIMEOUT_MS = 12_000;

/**
 * The unload hook gets a shorter budget on quit than it does on an explicit
 * unload: the user has asked the app to close, and no plugin's cleanup is worth
 * holding that window open for the full hook timeout.
 */
export const PLUGIN_SHUTDOWN_HOOK_TIMEOUT_MS = 1_500;

/** Ceiling for tearing every plugin down, however many are loaded. */
export const PLUGIN_DISPOSE_ALL_TIMEOUT_MS = 3_000;

/** Command palette invocations are user-facing; fail fast. */
export const PLUGIN_COMMAND_TIMEOUT_MS = 30_000;

/** Kept under host-core's 120s tool budget so the plugin-side error wins. */
export const PLUGIN_TOOL_TIMEOUT_MS = 110_000;

/** User-invoked Composer transforms share the bounded plugin tool budget. */
export const PLUGIN_COMPOSER_TRANSFORM_TIMEOUT_MS = PLUGIN_TOOL_TIMEOUT_MS;

export const MAX_COMPOSER_TRANSFORM_TEXT_LENGTH = 100_000;

/** Side completions sit under the plugin tool budget (ADR 0174). */
export const PLUGIN_COMPLETE_TIMEOUT_MS = 90_000;

/** Fixed panel operations are user-facing and must not hang the renderer. */
export const PLUGIN_PANEL_TIMEOUT_MS = 30_000;

/** OAuth login may wait for browser or device approval by the user. */
export const PLUGIN_PROVIDER_OAUTH_TIMEOUT_MS = 5 * 60_000;

export const PANEL_SKILL_CHANNELS = new Set([
  "skill.list",
  "skill.read",
  "skill.create",
  "skill.update",
  "skill.remove",
  "skill.setEnabled",
]);

/** A plugin may teach at most this many skills; the rest are ignored. */
export const MAX_SKILLS_PER_PLUGIN = 32;

/**
 * The delay a response advertises, verbatim — the value a plugin has to parse
 * itself. `retry-after-ms` wins over `retry-after`, the same precedence the
 * runtime's provider retry uses.
 */
export function retryAfterHeader(headers: Record<string, string>): string | undefined {
  let seconds: string | undefined;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "retry-after-ms") return value;
    if (lower === "retry-after") seconds ??= value;
  }
  return seconds;
}

/**
 * The audit entry for one completed `pi.net.fetch`. The response itself is
 * passed to the plugin untouched, so the entry reports the upstream status
 * verbatim: a 4xx/5xx is a failed call (`ok: false`), and that failed call
 * records the delay it advertised instead of a bare `429`. The host never
 * retries the plugin's request — retry and backoff are the plugin's own policy
 * (`docs/spec/07-plugins/03-plugin-api.md` §7) — so this is observability, not
 * a behaviour change: no field beyond these, and never a header set or a body.
 */
export function netFetchAuditEntry(
  pluginId: string,
  url: string,
  status: number,
  headers: Record<string, string>,
): Record<string, unknown> {
  const retryAfter = status < 400 ? undefined : retryAfterHeader(headers);
  return {
    pluginId,
    api: "net.fetch",
    ok: status < 400,
    ts: Date.now(),
    url,
    status,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}

/** Skill documents above this size are refused (prompt budget, not disk). */
export const MAX_SKILL_BYTES = 128 * 1024;

/** Catalog lines stay short — the body carries the detail. */
export const MAX_SKILL_DESCRIPTION_CHARS = 240;

/**
 * Theme ids accepted by `pi.themes.upsert` / `contributes.themes[].id`.
 * Namespaced form `plugin:<pluginId>:<themeId>` is built by `pluginThemeId`.
 */
export const THEME_LOCAL_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export const THEME_VARIABLES_SETTINGS_KEY = "__pi_themeVariables";

/** A plugin may bring at most this many MCP servers. */
export const MAX_MCP_SERVERS_PER_PLUGIN = 8;

/** A plugin may keep at most this many resident services alive. */
export const MAX_SERVICES_PER_PLUGIN = 4;

/** A resident service starts inside the hook budget or is marked failed. */
export const SERVICE_START_TIMEOUT_MS = PLUGIN_HOOK_TIMEOUT_MS;

/** Restart backoff: 1s, 2s, 4s … so a crash loop cannot busy-spin the app. */
export const SERVICE_RESTART_BASE_MS = 1_000;

export const SERVICE_RESTART_MAX_DELAY_MS = 30_000;

/** After this many failed restarts the plugin is left down for the user to fix. */
export const MAX_SERVICE_RESTARTS = 5;

/** A host process that stays up this long is healthy; the backoff resets. */
export const SERVICE_HEALTHY_MS = 60_000;

/** Convert Electron's signed Windows status into the process's unsigned code. */
export function childExitUnsigned(code: number): number {
  if (!Number.isFinite(code)) return code;
  return code < 0 ? code + 0x1_0000_0000 : code;
}

/** Hex form for Windows hard-fault codes, when the status is in that range. */
export function childExitHex(code: number): string | undefined {
  const unsigned = childExitUnsigned(code);
  if (!Number.isFinite(unsigned) || unsigned < 0x8000_0000 || unsigned > 0xffff_ffff) {
    return undefined;
  }
  return `0x${unsigned.toString(16).toUpperCase()}`;
}

/**
 * `exit code N`, plus the unsigned hex form in the range a Windows process
 * reports for a hard fault. Electron hands `code` through as a signed int, so
 * `-1073741819` is the same value as `0xC0000005`; printing both keeps the
 * number usable without interpreting what it means.
 */
export function childExitLabel(code: number): string {
  if (!Number.isFinite(code)) return "exit code unknown";
  const unsigned = childExitUnsigned(code);
  const hex = childExitHex(code);
  return `exit code ${unsigned}${hex ? ` (${hex})` : ""}`;
}

/** Bus payloads are messages, not file transfers. */
export const MAX_BUS_PAYLOAD_BYTES = 64 * 1024;

/** A plugin may hold at most this many live subscriptions. */
export const MAX_BUS_SUBSCRIPTIONS_PER_PLUGIN = 16;

/** Publish budget per plugin, so a hot loop cannot flood every other plugin. */
export const MAX_BUS_PUBLISH_PER_WINDOW = 100;

export const BUS_RATE_WINDOW_MS = 10_000;

/**
 * Delete budget per plugin per window. `recursive: false` does not bound the
 * blast radius on its own -- a glob followed by a loop of single-file removes
 * empties a workspace just as well as `rm -rf` does. Past the budget the user
 * is asked, which is what tells a cleanup routine apart from a wipe.
 */
export const MAX_DELETES_PER_WINDOW = 50;

export const DELETE_RATE_WINDOW_MS = 60_000;

/** Side completions spend user quota; keep a tight rolling brake. */
export const MAX_COMPLETES_PER_WINDOW = 8;

export const COMPLETE_RATE_WINDOW_MS = 60_000;

export const MAX_COMPLETE_SYSTEM_CHARS = 32 * 1024;

export const MAX_COMPLETE_MESSAGE_CHARS = 200_000;

/** Kept from the pre-scope implementation: a listing is not a search index. */
export const MAX_GLOB_MATCHES = 500;

/** Maximum bytes one plugin range call may cross the broker with. */
export const MAX_FS_READ_RANGE_BYTES = 8 * 1024 * 1024;

/**
 * Longest subject `ui.revealView` carries into a view. It travels in a query
 * parameter and an IPC frame, so it is bounded like every other free-form
 * string a plugin hands the host.
 */
export const MAX_VIEW_LOCATION_CHARS = 8 * 1024;

/** Directories `pi.fs.glob` never walks into; they are noise and are denied anyway. */
export const GLOB_SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__"]);

/** Entries in one plugin's write ledger; oldest are dropped past this. */
export const MAX_WRITE_LEDGER_ENTRIES = 2000;

/** Host-owned file inside the plugin's data dir; the plugin API cannot reach it. */
export const WRITE_LEDGER_FILE = "fs-write-ledger.json";

export type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type LoadedPlugin = {
  manifest: PluginManifest;
  runtimeId: string;
  path: string;
  development: boolean;
  permissions: Set<string>;
  /** Effective file scope, after legacy permission names are folded in. */
  fsPolicy: PluginFsPolicy;
  /** Legacy fs permission names this plugin still declares, for the UI notice. */
  legacyFs: string[];
  /** Directory the user picked for this plugin's `userSelected` root, if any. */
  userRoot?: string;
  /** Timestamps of recent deletes, backing the rate brake. */
  deletes: number[];
  /** Memory-only grants created by a real panel drop gesture. */
  dropGrants: Map<string, { fullPath: string; requestPath: string }>;
  agentSubscriptions: Map<string, string>;
  child?: PluginProcessHandle;
  pending: Map<string, PendingCall>;
  nextCallId: number;
  disposing: boolean;
  cleanupActive?: boolean;
};

export type PluginApiError = Error & { code?: string };

/** Crash-restart bookkeeping for one plugin's resident services. */
export type RestartRecord = {
  attempts: number;
  /** Pending restart, so an explicit unload can cancel it. */
  timer?: ReturnType<typeof setTimeout>;
  /** Clears `attempts` once the process has stayed up long enough. */
  healthy?: ReturnType<typeof setTimeout>;
};

export function apiError(code: string, message: string): PluginApiError {
  const err = new Error(message) as PluginApiError;
  err.code = code;
  return err;
}

/**
 * Error code one host API call answers with. Host services classify their own
 * failures as `errorCode` (agent-runtime, host-core) while this runtime's own
 * refusals carry `code`; the broker forwards whichever is present so a plugin
 * can branch on the same documented code the app uses instead of reading every
 * service failure as a generic one. Every other host boundary reads the same
 * precedence — `data.errorCode`, then `errorCode`, then `code`.
 */
export function pluginCallErrorCode(error: unknown): string {
  const candidate = error as
    | { code?: string; errorCode?: string; data?: { errorCode?: string } }
    | null
    | undefined;
  return (
    candidate?.data?.errorCode ??
    candidate?.errorCode ??
    candidate?.code ??
    "PLUGIN_API_FAILED"
  );
}

export function pluginActionEnum(schema: unknown): readonly string[] | null {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return null;
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return null;
  const action = (properties as Record<string, unknown>).action;
  if (!action || typeof action !== "object" || Array.isArray(action)) return null;
  const enumValue = (action as { enum?: unknown }).enum;
  if (!Array.isArray(enumValue)) return null;
  const values: string[] = [];
  for (const entry of enumValue) {
    if (typeof entry !== "string") return null;
    values.push(entry);
  }
  return values;
}

/**
 * Normalize and validate a plugin tools `planSafeActions` declaration
 * (ADR 0211). Every entry must be a string and, when the schema carries an
 * `action` enum, must be one of that enum. The validation here is the
 * final defense in depth: the runtime normally hides unsafe tools from the
 * model in Plan mode, but a stray call must still be rejected.
 */
export function normalizePlanSafeActions(
  raw: unknown,
  schema: unknown,
  toolName: string,
): readonly string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError(
      "INVALID_ARGUMENT",
      `plugin tool ${toolName} planSafeActions must be a string array`,
    );
  }
  const cleaned: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry) {
      throw apiError(
        "INVALID_ARGUMENT",
        `plugin tool ${toolName} planSafeActions entries must be non-empty strings`,
      );
    }
    if (cleaned.includes(entry)) continue;
    cleaned.push(entry);
  }
  const actionEnum = pluginActionEnum(schema);
  if (actionEnum) {
    const actionSet = new Set(actionEnum);
    for (const action of cleaned) {
      if (!actionSet.has(action)) {
        throw apiError(
          "INVALID_ARGUMENT",
          `plugin tool ${toolName} planSafeActions entry ${action} is not in the schema action enum`,
        );
      }
    }
  }
  return cleaned;
}

export const PLUGIN_SESSION_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;

export const PLUGIN_SESSION_MAX_CONTENT_BYTES = 512 * 1024;

export const PLUGIN_SESSION_MAX_TOOL_VALUE_BYTES = 256 * 1024;

export const PLUGIN_SESSION_MAX_JSON_DEPTH = 8;

export const PLUGIN_SESSION_RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function pluginSessionJsonDepth(value: unknown): number {
  if (Array.isArray(value)) {
    return 1 + Math.max(0, ...value.map(pluginSessionJsonDepth));
  }
  if (value && typeof value === "object") {
    return 1 + Math.max(0, ...Object.values(value).map(pluginSessionJsonDepth));
  }
  return 1;
}

export function pluginSessionJsonBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? Number.POSITIVE_INFINITY : new TextEncoder().encode(serialized).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Content-addressed blob refs a managed message may name. */
export const MANAGED_ATTACHMENT_REF = /^attachments\/[0-9a-f]{64}$/i;

/** Attachments one managed message may carry; the descriptors are tiny. */
export const MANAGED_ATTACHMENT_MAX = 32;

export const MANAGED_ATTACHMENT_NAME_MAX = 255;

export const MANAGED_ATTACHMENT_MIME_MAX = 128;

/**
 * Validate attachment descriptors crossing the plugin boundary. Only the ref
 * shape is trusted; the bytes live under `<dataDir>/attachments` and are read
 * or written through the owner-checked store, never by path.
 */
export function normalizeManagedAttachments(value: unknown): Array<Record<string, unknown>> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw apiError("INVALID_PARAMS", "attachments must be an array");
  if (value.length > MANAGED_ATTACHMENT_MAX) {
    throw apiError("LIMIT_EXCEEDED", `attachments exceed ${MANAGED_ATTACHMENT_MAX}`);
  }
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw apiError("INVALID_PARAMS", "attachment must be an object");
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.ref !== "string" || !MANAGED_ATTACHMENT_REF.test(item.ref)) {
      throw apiError("INVALID_PARAMS", "attachment ref must be attachments/<sha256>");
    }
    const name = typeof item.name === "string" ? item.name : "";
    if (!name || [...name].length > MANAGED_ATTACHMENT_NAME_MAX) {
      throw apiError("LIMIT_EXCEEDED", "attachment name is invalid");
    }
    if (item.kind !== "image" && item.kind !== "file") {
      throw apiError("INVALID_PARAMS", "attachment kind must be image or file");
    }
    if (item.mimeType !== undefined &&
        (typeof item.mimeType !== "string" || [...item.mimeType].length > MANAGED_ATTACHMENT_MIME_MAX)) {
      throw apiError("LIMIT_EXCEEDED", "attachment mimeType is invalid");
    }
    if (item.size !== undefined &&
        (typeof item.size !== "number" || !Number.isFinite(item.size) || item.size < 0)) {
      throw apiError("INVALID_PARAMS", "attachment size is invalid");
    }
    if (item.inlinePath !== undefined &&
        (typeof item.inlinePath !== "string" || [...item.inlinePath].length > 1024)) {
      throw apiError("LIMIT_EXCEEDED", "attachment inlinePath is invalid");
    }
    return {
      ref: item.ref,
      name,
      kind: item.kind,
      ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
      ...(item.size !== undefined ? { size: item.size } : {}),
      ...(item.inlinePath !== undefined ? { inlinePath: item.inlinePath } : {}),
    };
  });
}

export function validatePluginSessionPayload(input: unknown, kind: "import" | "batch" | "other"): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw apiError("INVALID_PARAMS", "session input must be an object");
  }
  if (pluginSessionJsonBytes(input) > PLUGIN_SESSION_MAX_PAYLOAD_BYTES) {
    throw apiError("LIMIT_EXCEEDED", "session payload exceeds 32 MiB");
  }
  if (pluginSessionJsonDepth(input) > PLUGIN_SESSION_MAX_JSON_DEPTH) {
    throw apiError("LIMIT_EXCEEDED", "session JSON depth exceeds 8");
  }
  if (kind === "other") return;
  const value = input as Record<string, unknown>;
  const entries = kind === "batch" ? value.sessions : [value];
  if (!Array.isArray(entries)) throw apiError("INVALID_PARAMS", "sessions must be an array");
  if (kind === "batch" && entries.length > 100) {
    throw apiError("LIMIT_EXCEEDED", "session batch exceeds 100 items");
  }
  if (kind === "import" && entries.length > 1) {
    throw apiError("INVALID_PARAMS", "session import accepts one item");
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw apiError("INVALID_PARAMS", "session item must be an object");
    }
    const item = entry as Record<string, unknown>;
    const title = typeof item.title === "string" ? item.title : "";
    const externalId = typeof item.externalId === "string" ? item.externalId : "";
    if (!title || [...title].length > 200) throw apiError("LIMIT_EXCEEDED", "title is invalid");
    if (!externalId || [...externalId].length > 256) {
      throw apiError("LIMIT_EXCEEDED", "externalId is invalid");
    }
    const createdAt = typeof item.createdAt === "string" ? item.createdAt : "";
    const updatedAt = typeof item.updatedAt === "string" ? item.updatedAt : "";
    const createdMs = Date.parse(createdAt);
    const updatedMs = Date.parse(updatedAt);
    if (!PLUGIN_SESSION_RFC3339.test(createdAt) || Number.isNaN(createdMs)) {
      throw apiError("INVALID_PARAMS", "createdAt must be RFC3339");
    }
    if (!PLUGIN_SESSION_RFC3339.test(updatedAt) || Number.isNaN(updatedMs)) {
      throw apiError("INVALID_PARAMS", "updatedAt must be RFC3339");
    }
    if (createdMs > updatedMs) throw apiError("INVALID_PARAMS", "createdAt is after updatedAt");
    if (!Array.isArray(item.messages) || item.messages.length > 2000) {
      throw apiError("LIMIT_EXCEEDED", "messages must contain at most 2000 items");
    }
    let previous = Number.NEGATIVE_INFINITY;
    for (const message of item.messages) {
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        throw apiError("INVALID_PARAMS", "message must be an object");
      }
      const row = message as Record<string, unknown>;
      if (!["user", "assistant", "tool"].includes(String(row.role))) {
        throw apiError("INVALID_PARAMS", "message role is invalid");
      }
      if (typeof row.content !== "string" || new TextEncoder().encode(row.content).byteLength > PLUGIN_SESSION_MAX_CONTENT_BYTES) {
        throw apiError("LIMIT_EXCEEDED", "message content exceeds 512 KiB");
      }
      const messageAt = typeof row.createdAt === "string" ? row.createdAt : "";
      const messageMs = Date.parse(messageAt);
      if (!PLUGIN_SESSION_RFC3339.test(messageAt) || Number.isNaN(messageMs) || messageMs < previous) {
        throw apiError("INVALID_PARAMS", "message timestamps must be monotonic RFC3339 values");
      }
      previous = messageMs;
      if (row.attachments !== undefined) {
        if (row.role !== "user") {
          throw apiError("INVALID_PARAMS", "attachments are only valid for user messages");
        }
        normalizeManagedAttachments(row.attachments);
      }
      if (row.role === "tool") {
        if (!row.toolName || !row.toolCallId || !["success", "error"].includes(String(row.toolStatus))) {
          throw apiError("INVALID_PARAMS", "tool message fields are invalid");
        }
        for (const field of ["toolArgs", "toolResult"]) {
          if (row[field] !== undefined && pluginSessionJsonBytes(row[field]) > PLUGIN_SESSION_MAX_TOOL_VALUE_BYTES) {
            throw apiError("LIMIT_EXCEEDED", `${field} exceeds 256 KiB`);
          }
        }
      }
    }
  }
}

export function normalizePluginSessionInput(
  input: unknown,
  kind: "import" | "batch" | "other",
): Record<string, unknown> {
  validatePluginSessionPayload(input, kind);
  return { ...(input as Record<string, unknown>) };
}

/**
 * Bound one message-level write payload (ADR 0351).
 *
 * The policy lives in `plugin-session-access` so it can be tested without a
 * plugin host; this wrapper only turns a problem into the broker's own error and
 * strips a scope the plugin must never set for itself.
 */
export function normalizePluginMessageWriteInput(
  input: unknown,
  shape: SessionWriteShape,
): Record<string, unknown> {
  const rejected = describeSessionWriteProblem(input, shape);
  if (rejected) throw apiError(rejected.code, rejected.message);
  const record = { ...(input as Record<string, unknown>) };
  // A plugin never chooses its own scope: the gateway sets it from the grants.
  delete record.scope;
  return record;
}

/** Longest session or turn id a plugin may name, matching the host's own bound. */
export const MAX_SESSION_ID_CHARS = 128;

/**
 * One line of suggestion text, in the form the composer draws: line breaks and
 * runs of whitespace fold to single spaces, and the result is cut at the SDK
 * ceiling. Shaping rather than refusing is deliberate — a plugin that asked for
 * a long or multi-line string still gets a usable suggestion instead of an
 * error it cannot repair from inside a turn.
 */
export function composerSuggestionText(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.replace(/\s+/g, " ").trim();
  return [...line].slice(0, PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS).join("").trim();
}

/** The requested lifetime, clamped into the range the SDK publishes. */
export function composerSuggestionTtl(value: unknown): number {
  if (value === undefined || value === null) return PLUGIN_COMPOSER_SUGGESTION_TTL_MS;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw apiError("INVALID_PARAMS", "ttlMs must be a number of milliseconds");
  }
  return Math.min(
    Math.max(Math.round(value), PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS),
    PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS,
  );
}

/**
 * Bounds for the read-only usage fact listing. The host RPC re-checks the
 * same windows, so a caller that skips this main-process side still cannot
 * widen the scan (spec 07-plugins/03 §usage).
 */
export const PLUGIN_USAGE_MAX_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;

export const PLUGIN_USAGE_DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Absent/null keeps the host default; anything else must be an integer. */
export function pluginUsageProjectId(value: Record<string, unknown>): number | undefined {
  const raw = value.projectId;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw apiError("INVALID_PARAMS", "projectId must be an integer");
  }
  return raw;
}

/**
 * Mirrors the host-side validation for `usage.listTurns`: absent/null fields
 * stay absent (the host applies the 30-day default window and 200-row page),
 * and anything out of range is rejected here so a plugin sees a plain
 * INVALID_PARAMS instead of a host round-trip. Implied bounds (now / now-30d)
 * are used only to check order and the 365-day cap.
 */
export function normalizePluginUsageListTurnsInput(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) {
    throw apiError("INVALID_PARAMS", "usage input must be an object");
  }
  const value = input as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  const intField = (key: string): number | undefined => {
    const raw = value[key];
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
      throw apiError("INVALID_PARAMS", `${key} must be a non-negative integer`);
    }
    normalized[key] = raw;
    return raw;
  };
  const fromMs = intField("fromMs");
  const toMs = intField("toMs");
  const resolvedTo = toMs ?? Date.now();
  const resolvedFrom = fromMs ?? resolvedTo - PLUGIN_USAGE_DEFAULT_WINDOW_MS;
  if (resolvedTo < resolvedFrom) {
    throw apiError("INVALID_PARAMS", "toMs must be >= fromMs");
  }
  if (resolvedTo - resolvedFrom > PLUGIN_USAGE_MAX_WINDOW_MS) {
    throw apiError("INVALID_PARAMS", "usage window must span at most 365 days");
  }
  if (value.sessionId !== undefined && value.sessionId !== null) {
    if (typeof value.sessionId !== "string" || !value.sessionId.trim()) {
      throw apiError("INVALID_PARAMS", "sessionId must be a non-empty string");
    }
    normalized.sessionId = value.sessionId;
  }
  const projectId = pluginUsageProjectId(value);
  if (projectId !== undefined) normalized.projectId = projectId;
  if (value.cursor !== undefined && value.cursor !== null) {
    if (typeof value.cursor !== "string") {
      throw apiError("INVALID_PARAMS", "cursor must be a string");
    }
    if (value.cursor) normalized.cursor = value.cursor;
  }
  if (value.limit !== undefined && value.limit !== null) {
    const limit = value.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw apiError("INVALID_PARAMS", "limit must be an integer between 1 and 500");
    }
    normalized.limit = limit;
  }
  return normalized;
}

/** Key for the per-service supervision map. */
export function serviceStateKey(pluginId: string, serviceId: string): string {
  return `${pluginId}:${serviceId}`;
}

/** One live bus subscription; the handler itself lives in the plugin process. */
export type BusSubscription = {
  id: string;
  pluginId: string;
  pattern: string;
};

/**
 * A runtime subscription is allowed when the manifest declared exactly that
 * pattern, or declared a wider one that covers it — narrowing `a.*` down to
 * `a.b` at runtime is fine, widening is not.
 */
export function busSubscribeAllowed(declared: string[] | undefined, pattern: string): boolean {
  if (!declared?.length) return false;
  if (declared.includes(pattern)) return true;
  return isValidBusTopic(pattern) && busTopicAllowed(declared, pattern);
}

/**
 * Permissions and file scope a plugin directory currently declares, with legacy
 * fs names already folded in so a hot reload compares like with like. Throws on
 * a manifest that is missing or unparseable, which is what a reload wants:
 * nothing is granted against a manifest nobody can read.
 */
export function readDeclaredAccess(pluginPath: string): {
  permissions: string[];
  fs: PluginFsPolicy;
} {
  const manifestPath = join(pluginPath, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("PLUGIN_INVALID: manifest.json missing");
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    permissions?: unknown;
    fs?: unknown;
  };
  const declared = Array.isArray(raw.permissions)
    ? raw.permissions.filter((entry): entry is string => typeof entry === "string")
    : [];
  const access = resolveFsAccess({ permissions: declared, fs: raw.fs });
  return { permissions: access.permissions, fs: access.policy };
}

/**
 * Scope a reload adds beyond what was approved. Patterns are compared as
 * written: narrowing a scope is always fine, and a widened one has to go back
 * through review rather than being reasoned about, because deciding whether one
 * glob covers another is not something to guess at behind the gateway.
 */
export function widenedFsScope(ceiling: PluginFsPolicy, next: PluginFsPolicy): string[] {
  const added: string[] = [];
  for (const mode of ["read", "write", "delete"] as const) {
    const before = ceiling[mode];
    const after = next[mode];
    if (!after) continue;
    if (!before) {
      added.push(`fs.${mode}`);
      continue;
    }
    if (after.root !== before.root) added.push(`fs.${mode}.root=${after.root}`);
    if (after.own && !before.own) added.push(`fs.${mode}.own`);
    for (const pattern of after.scope) {
      if (!before.scope.includes(pattern)) added.push(`fs.${mode}.scope=${pattern}`);
    }
  }
  return added;
}

/**
 * Manifest and folded access a development plugin directory declares right now,
 * for the permission review that has to happen before it is loaded. The same
 * read a reload performs, plus the identity the review UI needs to name it
 * before its first load.
 */
export function readDevPluginDeclaration(pluginPath: string): {
  manifest: PluginManifest;
  permissions: string[];
  fs: PluginFsPolicy;
} {
  const manifestPath = join(pluginPath, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("PLUGIN_INVALID: manifest.json missing");
  }
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  const validated = validateManifest(raw);
  if (!validated.ok || !validated.manifest) {
    throw new Error(`PLUGIN_INVALID: ${validated.error}`);
  }
  const access = readDeclaredAccess(pluginPath);
  return { manifest: validated.manifest, permissions: access.permissions, fs: access.fs };
}

/**
 * `realpath` with the input as its own fallback, for a path that may not exist
 * yet. Containment is decided by the host-runtime workspace-files checks; this only exists so the
 * relative path we compare scopes against is expressed in the same terms.
 */
export function realpathOrSelf(path: string): string {
  try {
    // Use the native implementation so Windows returns the same canonical
    // long-path spelling as fs.promises.realpath used by the host resolver.
    return realpathSync.native(resolve(path));
  } catch {
    return resolve(path);
  }
}

/**
 * Resolve a plugin-relative path, or null when it would leave the plugin
 * directory. Manifest validation already rejects `..`, so this is defense in
 * depth against symlinked or oddly-cased contributions.
 */
export function resolveInsidePlugin(pluginPath: string, relative: string): string | null {
  const root = resolve(pluginPath);
  const target = resolve(root, relative);
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target !== root && target.startsWith(prefix) ? target : null;
}

/**
 * Resolve one theme's declared assets to files inside the plugin package.
 *
 * Package-relative assets are canonicalized after the plugin's `onLoad` hook
 * and rechecked by `resolveThemeAsset` before every host-scheme read. Absolute
 * assets retain their existing behavior.
 */
export function resolveThemeAssets(
  pluginPath: string,
  declared: readonly string[],
): { files: Map<string, string>; dropped: number } {
  const files = new Map<string, string>();
  if (!declared.length) return { files, dropped: 0 };
  let total = 0;
  let dropped = 0;
  for (const asset of declared) {
    const normalized = normalizeThemeAssetPath(asset);
    if (!normalized || normalized.split("/").some((segment) => segment.toLowerCase() === "node_modules")) {
      dropped += 1;
      continue;
    }
    const absolute = isExternalThemeAssetPath(normalized)
      ? resolveAbsoluteThemeAssetPath(normalized)
      : resolvePackageThemeAssetPath(pluginPath, normalized);
    if (!absolute || !existsSync(absolute)) {
      dropped += 1;
      continue;
    }
    try {
      total += statSync(absolute).size;
    } catch {
      dropped += 1;
      continue;
    }
    files.set(normalized, absolute);
  }
  if (total > THEME_ASSET_MAX_BYTES) return { files: new Map(), dropped: declared.length };
  return { files, dropped };
}

/**
 * Read `contributes.windowAppearance`.
 *
 * Only the two palette slots the host honours survive; the shape is the
 * manifest validator's job, and anything that slips past it is dropped here
 * rather than handed to `setBackgroundColor`.
 */
export function resolveWindowBackground(
  value: unknown,
): { light?: string; dark?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const backgroundColor = (value as { backgroundColor?: unknown }).backgroundColor;
  if (!backgroundColor || typeof backgroundColor !== "object") return undefined;
  const result: { light?: string; dark?: string } = {};
  for (const key of ["light", "dark"] as const) {
    const color = (backgroundColor as Record<string, unknown>)[key];
    if (typeof color === "string" && WINDOW_BACKGROUND_COLOR_PATTERN.test(color)) {
      result[key] = color;
    }
  }
  return result.light || result.dark ? result : undefined;
}

export function resolveWindowCornerRadius(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  const radius = (value as { cornerRadius?: unknown }).cornerRadius;
  return typeof radius === "number" && Number.isInteger(radius) &&
    radius >= 0 && radius <= MAX_WINDOW_CORNER_RADIUS
    ? radius
    : undefined;
}

/** Default spawner: an Electron utilityProcess per plugin. */
export const spawnUtilityProcess: PluginProcessSpawner = async ({ pluginId, entry }) => {
  const { utilityProcess } = await import("electron");
  const child = utilityProcess.fork(entry, [], {
    serviceName: `pi-plugin-${pluginId.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
    stdio: "pipe",
    env: pluginChildEnv(pluginId),
  });
  return {
    postMessage: (message) => child.postMessage(message),
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    onLog: (handler) => {
      child.stdout?.on("data", (chunk: Buffer | string) => handler("info", String(chunk).trimEnd()));
      child.stderr?.on("data", (chunk: Buffer | string) => handler("error", String(chunk).trimEnd()));
    },
    kill: () => {
      child.kill();
    },
  };
};

export const SPEECH_HTTP_PARSE = new Set([
  "bytes",
  "json-text",
  "json-path",
  "openai-transcription",
  "openai-chat-audio",
]);

export function parseSpeechAdapterReply(value: unknown): {
  kind: "text" | "audio" | "http";
  text?: string;
  mimeType?: string;
  data?: string;
  call?: Record<string, unknown>;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw apiError("INVALID_ARGUMENT", "speech adapter reply is invalid");
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "text") {
    const text = typeof record.text === "string" ? record.text.trim() : "";
    if (!text) throw apiError("PROVIDER_ERROR", "speech adapter returned empty text");
    return { kind: "text", text };
  }
  if (record.kind === "audio") {
    const data = typeof record.data === "string" ? record.data.trim() : "";
    const mimeType =
      typeof record.mimeType === "string" && record.mimeType.trim()
        ? record.mimeType.trim()
        : "application/octet-stream";
    if (!data) throw apiError("PROVIDER_ERROR", "speech adapter returned empty audio");
    return { kind: "audio", mimeType, data };
  }
  if (record.kind === "http") {
    const call = record.call;
    if (!call || typeof call !== "object" || Array.isArray(call)) {
      throw apiError("INVALID_ARGUMENT", "speech adapter http call is invalid");
    }
    const spec = call as Record<string, unknown>;
    if (typeof spec.url !== "string" || !spec.url.trim()) {
      throw apiError("INVALID_ARGUMENT", "speech adapter http call is invalid");
    }
    if (typeof spec.parse !== "string" || !SPEECH_HTTP_PARSE.has(spec.parse)) {
      throw apiError("INVALID_ARGUMENT", "speech adapter http parse is invalid");
    }
    return { kind: "http", call: spec };
  }
  throw apiError("INVALID_ARGUMENT", "speech adapter reply kind is invalid");
}

/**
 * Which audio permission each declared method belongs to. Capture and playback
 * are separate grants, so a playback-only plugin must not be told that a
 * capture method exists.
 */
export const AUDIO_PLAYBACK_APIS = new Set([
  "audio.openOutput",
  "audio.writeOutput",
  "audio.stopOutput",
  "audio.closeOutput",
]);
