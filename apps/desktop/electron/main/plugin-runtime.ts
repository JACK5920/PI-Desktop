import { readFileSync, existsSync, mkdirSync, writeFileSync, realpathSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { LoadedSkillDocument } from "./skill-document";
import { assertLocalPluginRoot, pluginFsReadOptions, readRemotePluginFiles } from "./plugin-remote-files";
import { SESSION_WRITE_GRANTS, resolveSessionScope, type SessionAccessScope, type SessionAccessVerb, type SessionWriteApi } from "./plugin-session-access";
import { busTopicAllowed, isDeniedFsPath, isFsPathInScope, isValidBusTopic, isValidBusTopicPattern, isNetSocketUrlAllowedWithGrant, isNetUrlAllowedWithGrant, matchesBusTopic, normalizeFsPath, parseNetDomains, parseSkillFrontmatter, pluginMcpToolKey, pluginSkillId, pluginThemeId, pluginToolName, resolveMcpRefs, isExternalThemeAssetPath, normalizeThemeAssetPath, sanitizeThemeCss, skillIdFromPath, themeAssetUrl, formatPluginThemeVariables, normalizePluginThemeVariableValues, THEME_ASSET_MAX_BYTES, THEME_CSS_MAX_BYTES, resolvePluginLocalizedString, validateManifest, validateMcpServer, type PluginActiveSession, type PluginCompleteInput, type PluginCompleteResult, type PluginFsMode, type PluginFsPolicy, type PluginFsRule, type PluginFsReadOptions, type PluginLlmContext, type PluginManifest, type PluginNetEgressGrant, type PluginProviderOAuthRequest, type PluginProviderContrib, type PluginRevealViewInput, type PluginServiceContrib, type PluginSettingContrib, type PluginComposerTransformInput, type PluginComposerSuggestInput, type PluginComposerSuggestResult, type PluginComposerClearSuggestionInput, type PluginModelContextInput, type PluginSkillContrib, type PluginThemeVariableContrib } from "@pi-desktop/plugin-sdk";
import { isAllowedKeybinding, isReservedKeybinding, normalizeKeybinding, type PluginRendererDescriptor, type PluginServiceStatus, type PluginSettingDefinition, type PluginComposerTransformMeta } from "@pi-desktop/shared";
import { resolveRealPathForCreateWithinRoot, resolveRealPathWithinRoot, resolveWithinRoot } from "@pi-desktop/host-runtime";
import { readThemeAssetBytes, resolveAbsoluteThemeAssetPath, resolvePackageThemeAssetPath, themeAssetGroupWithinBudget } from "./plugin-theme-assets.js";
import { desktopDataDir } from "./data-paths";
import { McpServerClient } from "./plugin-mcp";
import { PluginToolInvocations, type PluginToolInvocation } from "./plugin-tool-invocations";
import { pluginWorkspaceForCall, pluginWorkspacePath } from "./plugin-workspace-context";
import { McpCallRegistry } from "./mcp-call-registry";
import { RendererCallRelay, rendererDescriptorFor, resolveRendererSourcePath } from "./plugin-renderer-extension";
import { DevPluginWatcher, type DevPluginWatcherDeps } from "./plugin-watcher";
import { type PluginSocketEvent } from "./plugin-websocket";
import { PluginShortcutError, type PluginShortcutEntry } from "./plugin-shortcut-registry";
import { AUDIO_PLAYBACK_APIS, BUS_RATE_WINDOW_MS, COMPLETE_RATE_WINDOW_MS, DELETE_RATE_WINDOW_MS, MAX_BUS_PAYLOAD_BYTES, MAX_BUS_PUBLISH_PER_WINDOW, MAX_BUS_SUBSCRIPTIONS_PER_PLUGIN, MAX_COMPLETES_PER_WINDOW, MAX_COMPLETE_MESSAGE_CHARS, MAX_COMPLETE_SYSTEM_CHARS, MAX_COMPOSER_TRANSFORM_TEXT_LENGTH, MAX_DELETES_PER_WINDOW, MAX_MCP_SERVERS_PER_PLUGIN, MAX_SERVICES_PER_PLUGIN, MAX_SERVICE_RESTARTS, MAX_SESSION_ID_CHARS, MAX_SKILLS_PER_PLUGIN, MAX_SKILL_BYTES, MAX_SKILL_DESCRIPTION_CHARS, MAX_VIEW_LOCATION_CHARS, MAX_WRITE_LEDGER_ENTRIES, PANEL_SKILL_CHANNELS, PLUGIN_COMPLETE_TIMEOUT_MS, PLUGIN_COMPOSER_TRANSFORM_TIMEOUT_MS, PLUGIN_PANEL_TIMEOUT_MS, PLUGIN_PROVIDER_OAUTH_TIMEOUT_MS, SERVICE_HEALTHY_MS, THEME_LOCAL_ID_PATTERN, THEME_VARIABLES_SETTINGS_KEY, WRITE_LEDGER_FILE, apiError, busSubscribeAllowed, composerSuggestionText, composerSuggestionTtl, normalizeManagedAttachments, parseSpeechAdapterReply, realpathOrSelf, resolveInsidePlugin, resolveThemeAssets, resolveWindowBackground, resolveWindowCornerRadius, serviceStateKey, widenedFsScope } from "./plugin-runtime-support";
import type { BusSubscription, LoadedPlugin, PluginApiError, PluginHostServices, PluginOAuthProvider, PluginPanelBridgeContext, RegisteredAgentExtension, RegisteredCommand, RegisteredPluginSkill, RegisteredPluginTheme, RegisteredPluginTool, RestartRecord } from "./plugin-runtime-support";
import { startServicesImpl, stopServicesImpl, markServicesImpl, superviseCrashImpl, restartAfterCrashImpl, handleChildExitImpl, handleChildMessageImpl, sendToChildImpl, disposeAllImpl, disposePluginImpl, unloadImpl, reloadDevPluginImpl, watchDevPluginImpl, loadFromPathImpl } from "./plugin-runtime-lifecycle.js";
import { dispatchHostCallImpl } from "./plugin-runtime-dispatch";
import { interfaceHostApi } from "./plugin-host-interface";
import { filesHostApi } from "./plugin-host-files";
import { systemHostApi } from "./plugin-host-system";
// PluginRuntime orchestrates plugin runtime behaviour on top of the
// helpers in plugin-runtime-support.ts. Top-level helpers, constants and types live
// there and are re-exported here so existing imports keep working.



export { PLUGIN_COMPLETE_TIMEOUT_MS, MAX_DELETES_PER_WINDOW, MAX_COMPLETES_PER_WINDOW, MAX_COMPLETE_SYSTEM_CHARS, MAX_COMPLETE_MESSAGE_CHARS, widenedFsScope, readDevPluginDeclaration, resolveInsidePlugin } from "./plugin-runtime-support";
export type { RegisteredCommand, RegisteredPluginTool, RegisteredAgentExtension, RegisteredPluginSkill, RegisteredPluginTheme, PluginPanelRequest, PluginPanelBridgeContext, PluginProcessHandle, PluginProcessSpawner, PluginFsConsentRequest, PluginFsConsentAnswer, PluginDesktopConsentRequest, PluginHostServices, PluginOAuthProvider } from "./plugin-runtime-support";

import type { RuntimeInternals } from "./plugin-runtime-internal";

export class PluginRuntime {
  // Only the owner can pass its live state to the extracted modules. Never copy fields or rebind callbacks.
  private get internals(): RuntimeInternals {
    return this as unknown as RuntimeInternals;
  }

  private commands = new Map<string, RegisteredCommand>();
  private tools = new Map<string, RegisteredPluginTool>();
  private speechAdapters = new Map<string, {
    protocol: string;
    label: string;
    roles: Array<"transcribe" | "synthesize">;
    pluginId: string;
  }>();
  private skills = new Map<string, RegisteredPluginSkill>();
  private agentExtensions = new Map<string, RegisteredAgentExtension>();
  private themes = new Map<string, RegisteredPluginTheme>();
  /**
   * Declared theme assets, keyed by plugin id and then by the package-relative
   * path the sheet writes. The `plugin-asset:` handler answers only from here,
   * so a path nobody declared has no URL at all (ADR 0248).
   */
  private themeAssets = new Map<string, Map<string, string>>();
  private themeAssetGroups = new Map<string, Map<string, ReadonlyMap<string, string>>>();
  private mcpClients = new Map<string, McpServerClient[]>();
  private readonly mcpCalls = new McpCallRegistry();
  private serviceStates = new Map<string, PluginServiceStatus>();
  private restarts = new Map<string, RestartRecord>();
  private busSubscriptions = new Map<string, BusSubscription>();
  private busRate = new Map<string, { windowStart: number; count: number }>();
  private readonly toolInvocations = new PluginToolInvocations();
  private readonly rendererCalls = new RendererCallRelay();
  private completeRate = new Map<string, { windowStart: number; count: number }>();
  /**
   * File accesses the user allowed for the rest of the run, keyed
   * `<mode>:<directory>`. In memory only: a session grant that outlived the
   * session would be a standing permission nobody reviewed.
   */
  private fsConsent = new Map<string, Set<string>>();
  /** Cached write ledgers, keyed by plugin id. */
  private writeLedgers = new Map<string, Record<string, number>>();
  private nextBusSubscription = 1;
  /** Plugins being reloaded by the supervisor; their backoff must survive. */
  private restarting = new Set<string>();
  private loaded = new Map<string, LoadedPlugin>();
  private toasts: Array<{ message: string; level?: string }> = [];
  private services: PluginHostServices;
  /**
   * Development plugins under watch, with the permission ceiling the user
   * approved when they picked the folder. Survives a failed reload so the fix
   * that follows a syntax error still gets picked up.
   */
  private devPlugins = new Map<
    string,
    { path: string; permissions: string[]; fs: PluginFsPolicy }
  >();
  /** Plugin ids inside `reloadDevPlugin`, whose watch must outlive the unload. */
  private reloading = new Set<string>();
  private watcher: DevPluginWatcher;

  constructor(
    services?: Partial<PluginHostServices>,
    watcherOptions?: Pick<DevPluginWatcherDeps, "watch" | "debounceMs" | "max">,
  ) {
    this.services = {
      getWorkspacePath: () => null,
      showToast: (message, level) => {
        this.toasts.push({ message, level });
      },
      notify: (input) => {
        this.toasts.push({ message: `${input.title}${input.body ? `: ${input.body}` : ""}` });
      },
      getNotificationPermission: () => "unsupported",
      requestNotificationPermission: async () => "unsupported",
      showNativeNotification: async () => ({
        shown: false,
        permission: "unsupported",
      }),
      openExternal: async () => {
        throw apiError("UNSUPPORTED", "openExternal service missing");
      },
      openPath: async () => {
        throw apiError("UNSUPPORTED", "openPath service missing");
      },
      openInBrowser: async () => {
        throw apiError("UNAVAILABLE", "Browser service missing");
      },
      readClipboard: async () => "",
      writeClipboard: async () => undefined,
      readClipboardHistory: async () => [],
      openPanel: async (request) => {
        this.toasts.push({ message: `Opened panel for ${request.pluginId}` });
      },
      closePanel: async () => undefined,
      ...services,
    };
    this.watcher = new DevPluginWatcher({
      ...watcherOptions,
      reload: (pluginId) => this.reloadDevPlugin(pluginId),
      onProblem: (pluginId, message) => {
        this.services.audit?.({
          pluginId,
          api: "plugin.watch.error",
          ok: false,
          message,
          ts: Date.now(),
        });
      },
    });
  }

  setServices(services: Partial<PluginHostServices>): void {
    this.services = { ...this.services, ...services };
  }

  getCommands(): RegisteredCommand[] {
    return [...this.commands.values()];
  }

  getTools(): RegisteredPluginTool[] {
    return [...this.tools.values()];
  }

  getSpeechAdapter(protocol: string) {
    return this.speechAdapters.get(protocol);
  }

  listSpeechAdapters() {
    return [...this.speechAdapters.values()].map((entry) => ({
      id: entry.protocol,
      label: entry.label,
      roles: [...entry.roles],
      source: "plugin" as const,
      pluginId: entry.pluginId,
    }));
  }

  async runSpeechAdapter(
    job: { binding: { protocol: string } } & Record<string, unknown>,
    payload: Record<string, unknown>,
  ) {
    const adapter = this.speechAdapters.get(String(job.binding.protocol));
    if (!adapter) {
      throw apiError("SPEECH_PROTOCOL_UNSUPPORTED", `unknown speech protocol: ${job.binding.protocol}`);
    }
    const loaded = this.loaded.get(adapter.pluginId);
    if (!loaded?.child || loaded.disposing) {
      throw apiError("NOT_FOUND", `plugin not loaded: ${adapter.pluginId}`);
    }
    const reply = await this.sendToChild(
      loaded,
      {
        t: "call",
        method: "speech.handle",
        payload: { protocol: adapter.protocol, ...payload, role: (job as { role?: string }).role },
      },
      60_000,
    );
    return parseSpeechAdapterReply(reply);
  }

  /** ExtensionAPI modules from loaded plugins holding `agent.extension`. */
  getAgentExtensions(): RegisteredAgentExtension[] {
    return [...this.agentExtensions.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Catalog of active plugin skills, ordered by id for a stable prompt. */
  getSkills(): RegisteredPluginSkill[] {
    return [...this.skills.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Themes contributed by loaded plugins, ordered by id for a stable list. */
  getThemes(): RegisteredPluginTheme[] {
    return [...this.themes.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Absolute path of one declared theme asset, or null.
   *
   * The `plugin-asset:` handler calls this for every request, so a disabled
   * plugin, an undeclared path, and a path outside the package all answer null
   * for the same reason.
   */
  /**
   * Serve an absolute local file to a theme that referenced it by path.
   *
   * A runtime-registered theme has no manifest entry to declare assets in, so the
   * reference itself is the authorization: an absolute path on the extension
   * whitelist that exists on disk is added to this plugin's asset map for as long
   * as the plugin stays loaded (unloading a plugin clears the whole map).
   *
   * The upsert is a message, not a file write, so a theme can pick up a new image
   * without the plugin reloading.
   */
  private externalThemeAsset(loaded: LoadedPlugin, target: string): string | null {
    const key = normalizeThemeAssetPath(target);
    if (!key || !isExternalThemeAssetPath(key)) return null;
    const absolute = resolveAbsoluteThemeAssetPath(key);
    if (!absolute) return null;
    let stats: Stats;
    try {
      stats = statSync(absolute);
    } catch {
      return null;
    }
    if (!stats.isFile() || stats.size > THEME_ASSET_MAX_BYTES) return null;
    let registry = this.themeAssets.get(loaded.manifest.id);
    if (!registry) {
      registry = new Map();
      this.themeAssets.set(loaded.manifest.id, registry);
    }
    registry.set(key, absolute);
    return themeAssetUrl(loaded.manifest.id, key);
  }

  resolveThemeAsset(pluginId: string, assetPath: string): Uint8Array | null {
    const normalized = normalizeThemeAssetPath(assetPath);
    if (!normalized) return null;
    const registered = this.themeAssets.get(pluginId)?.get(normalized);
    if (!registered) return null;
    const loaded = this.loaded.get(pluginId);
    if (!loaded) return null;
    const current = isExternalThemeAssetPath(normalized)
      ? resolveAbsoluteThemeAssetPath(normalized)
      : resolvePackageThemeAssetPath(loaded.path, normalized);
    if (current !== registered) return null;
    const groups = this.themeAssetGroups.get(pluginId);
    const owners = groups ? [...groups.values()].filter((group) => group.has(normalized)) : [];
    if (owners.some((group) => !themeAssetGroupWithinBudget(loaded.path, group))) return null;
    return readThemeAssetBytes(registered);
  }

  /** Supervision state of every resident service, ordered for a stable list. */
  getServiceStates(): PluginServiceStatus[] {
    return [...this.serviceStates.values()].sort(
      (a, b) =>
        a.pluginId.localeCompare(b.pluginId) || a.serviceId.localeCompare(b.serviceId),
    );
  }

  /**
   * Read one skill document on demand (the model asks for it by id through the
   * `Skill` tool). Front matter is stripped so the model sees instructions
   * only, and the size cap is re-checked because the file may have changed
   * since load.
   */
  loadSkillBody(id: string): LoadedSkillDocument {
    const skill = this.skills.get(id);
    if (!skill) throw apiError("NOT_FOUND", `unknown skill: ${id}`);
    if (!this.loaded.has(skill.pluginId)) {
      throw apiError("NOT_FOUND", `plugin not loaded: ${skill.pluginId}`);
    }
    let raw: string;
    try {
      raw = readFileSync(skill.path, "utf8");
    } catch {
      throw apiError("NOT_FOUND", `skill document missing: ${id}`);
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_SKILL_BYTES) {
      throw apiError("INVALID_ARGUMENT", `skill document too large: ${id}`);
    }
    const parsed = parseSkillFrontmatter(raw);
    if (!parsed.body) {
      throw apiError("INVALID_ARGUMENT", `skill document is empty: ${id}`);
    }
    this.services.audit?.({
      pluginId: skill.pluginId,
      api: "plugin.skill.load",
      ok: true,
      skillId: skill.id,
      ts: Date.now(),
    });
    return { id: skill.id, name: skill.name, body: parsed.body, location: skill.path };
  }

  /**
   * Source resolver behind the `plugin-renderer://` scheme: the current load
   * of a permission-granted plugin serves module files from inside its own
   * package, and nothing else (`docs/plugin-plan/ui/`).
   */
  resolveRendererSource(pluginId: string, generation: number, requestPath: string): string | null {
    return resolveRendererSourcePath(this.loaded.get(pluginId), generation, requestPath);
  }

  /** What the renderer host loads for this plugin, while it may load anything. */
  rendererDescriptor(pluginId: string): PluginRendererDescriptor | undefined {
    return rendererDescriptorFor(this.loaded.get(pluginId));
  }

  /**
   * The `plugin.call` relay: a renderer slot component asks its own plugin
   * for one JSON answer (`docs/plugin-plan/render/plugin-call/`).
   */
  async callRenderer(pluginId: string, method: string, args: unknown): Promise<unknown> {
    const loaded = this.loaded.get(pluginId);
    return this.rendererCalls.call(
      pluginId,
      loaded?.child ? loaded : undefined,
      method,
      args,
      (plugin, payload, timeoutMs) =>
        this.sendToChild(plugin, { t: "call", method: "renderer.call", payload }, timeoutMs),
    );
  }

  /** User-facing transform actions from loaded plugins with explicit consent. */
  getComposerTransforms(pluginId?: string): PluginComposerTransformMeta[] {
    const locale = this.services.getLocale?.();
    const result: PluginComposerTransformMeta[] = [];
    const candidates = pluginId
      ? [this.loaded.get(pluginId)].filter((plugin): plugin is LoadedPlugin => Boolean(plugin))
      : [...this.loaded.values()];
    for (const loaded of candidates) {
      if (loaded.disposing || !loaded.permissions.has("composer.transform")) continue;
      const transforms = loaded.manifest.contributes?.composerTransforms ?? [];
      for (const transform of transforms) {
        result.push({
          pluginId: loaded.manifest.id,
          pluginName: loaded.manifest.name,
          id: transform.id,
          title: resolvePluginLocalizedString(transform.title, locale, transform.id),
          undoTitle: resolvePluginLocalizedString(
            transform.undoTitle,
            locale,
            `Undo ${resolvePluginLocalizedString(transform.title, locale, transform.id)}`,
          ),
        });
      }
    }
    return result;
  }

  /** Capture only providers permitted at the first request of a durable turn. */
  modelContextProviders(inScope: (pluginId: string) => boolean) {
    return [...this.loaded.values()]
      .filter((loaded) => loaded.manifest.contributes?.modelContext === true && loaded.child &&
        !loaded.disposing && loaded.permissions.has("agent.modelContext") && inScope(loaded.manifest.id))
      .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id))
      .slice(0, 8)
      .map((loaded) => {
        const pluginId = loaded.manifest.id;
        const eligible = () => this.loaded.get(pluginId) === loaded && Boolean(loaded.child) &&
          !loaded.disposing && loaded.permissions.has("agent.modelContext") && inScope(pluginId);
        return {
          pluginId,
          eligible,
          read: async (input: PluginModelContextInput, signal: AbortSignal): Promise<string | undefined> => {
            if (!eligible() || signal.aborted) return undefined;
            try {
              const result = await this.sendToChild(loaded,
                { t: "call", method: "agent.modelContext", payload: input }, 250, signal);
              if (!eligible() || signal.aborted || result === null) return undefined;
              const text = (result as { text?: unknown } | undefined)?.text;
              if (typeof text !== "string" || text.length > 4096 || Buffer.byteLength(text, "utf8") > 4096) {
                throw apiError("PLUGIN_INVALID_RESULT", "invalid model context contribution");
              }
              return text.trim() || undefined;
            } catch (error) {
              if (!signal.aborted) this.services.audit?.({
                pluginId, api: "agent.modelContext", ok: false,
                errorCode: (error as PluginApiError)?.code ?? "PLUGIN_CONTEXT_FAILED", ts: Date.now(),
              });
              return undefined;
            }
          },
        };
      });
  }

  /** Invoke only a declared action; the plugin receives the draft text alone. */
  async runComposerTransform(
    input: PluginComposerTransformInput & { pluginId: string },
  ): Promise<string> {
    const pluginId = typeof input?.pluginId === "string" ? input.pluginId.trim() : "";
    const transformId = typeof input?.id === "string" ? input.id.trim() : "";
    const text = typeof input?.text === "string" ? input.text : "";
    const modelKey = typeof input?.modelKey === "string" ? input.modelKey.trim() : undefined;
    if (
      !pluginId ||
      !transformId ||
      !text.trim() ||
      text.length > MAX_COMPOSER_TRANSFORM_TEXT_LENGTH
    ) {
      throw apiError("INVALID_ARGUMENT", "composer transform input is invalid");
    }
    if (modelKey && modelKey.length > 512) {
      throw apiError("INVALID_ARGUMENT", "composer transform modelKey is invalid");
    }
    const loaded = this.loaded.get(pluginId);
    if (!loaded || loaded.disposing || !loaded.child) {
      throw apiError("NOT_FOUND", "composer transform plugin is not loaded");
    }
    this.assertPermission(loaded, "composer.transform");
    const transform = (loaded.manifest.contributes?.composerTransforms ?? []).find(
      (entry) => entry.id === transformId,
    );
    if (!transform) throw apiError("NOT_FOUND", "composer transform is not declared");

    const startedAt = Date.now();
    try {
      const result = await this.sendToChild(
        loaded,
        {
          t: "call",
          method: "composer.transform",
          payload: { id: transformId, text, ...(modelKey ? { modelKey } : {}) },
        },
        PLUGIN_COMPOSER_TRANSFORM_TIMEOUT_MS,
      );
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "composer transform plugin was unloaded");
      }
      if (typeof result !== "string" || result.length > MAX_COMPOSER_TRANSFORM_TEXT_LENGTH) {
        throw apiError("PLUGIN_INVALID_RESULT", "composer transform must return a text string");
      }
      this.services.audit?.({
        pluginId,
        api: "composer.transform",
        ok: true,
        transformId,
        durationMs: Date.now() - startedAt,
        ts: Date.now(),
      });
      return result;
    } catch (error) {
      this.services.audit?.({
        pluginId,
        api: "composer.transform",
        ok: false,
        transformId,
        errorCode: (error as PluginApiError)?.code ?? "PLUGIN_TRANSFORM_FAILED",
        durationMs: Date.now() - startedAt,
        ts: Date.now(),
      });
      throw error;
    }
  }

  /** Called only after host-core resolves the durable owning plugin. */
  async submitManagedSession(
    pluginId: string,
    input: {
      sessionId: string;
      messageId: string;
      content: string;
      attachments?: unknown;
    },
  ): Promise<void> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded || loaded.disposing || !loaded.child) throw apiError("PLUGIN_UNLOADED", "Session owner plugin is unavailable");
    this.assertPermission(loaded, "session.manage.own");
    if (!input.messageId || input.messageId.length > 256 || input.content.length > 100_000) {
      throw apiError("INVALID_ARGUMENT", "managed session input is invalid");
    }
    const attachments = normalizeManagedAttachments(input.attachments);
    if (!input.content.trim() && !attachments.length) {
      throw apiError("INVALID_ARGUMENT", "managed session input is invalid");
    }
    const result = await this.sendToChild(
      loaded,
      { t: "call", method: "session.submit", payload: { ...input, attachments } },
      PLUGIN_COMPOSER_TRANSFORM_TIMEOUT_MS,
    );
    if (this.loaded.get(pluginId) !== loaded || loaded.disposing) throw apiError("PLUGIN_UNLOADED", "Session owner plugin was unloaded");
    if ((result as { accepted?: unknown })?.accepted !== true) throw apiError("PLUGIN_INVALID_RESULT", "Session send was not acknowledged");
  }

  getLoaded(pluginId: string): LoadedPlugin | undefined {
    return this.loaded.get(pluginId);
  }

  /** OAuth provider entries exposed to the Host's provider sign-in surface. */
  listOAuthProviders(): PluginOAuthProvider[] {
    const result: PluginOAuthProvider[] = [];
    for (const loaded of this.loaded.values()) {
      if (!loaded.permissions.has("provider.oauth")) continue;
      const providers = (loaded.manifest.contributes?.providers ?? []) as PluginProviderContrib[];
      for (const provider of providers) {
        if (provider.authKind !== "oauth") continue;
        result.push({
          pluginId: loaded.manifest.id,
          runtimeId: loaded.runtimeId,
          contributionId: provider.id,
          providerId: `plugin:${loaded.manifest.id}:${provider.id}`,
          name: provider.name,
          loginLabel: provider.oauth?.loginLabel,
          isSubscription: provider.oauth?.isSubscription === true,
        });
      }
    }
    return result;
  }

  /** Invoke a declared provider's OAuth hook after rechecking its grant and owner. */
  async invokeProviderOAuth(
    pluginId: string,
    contributionId: string,
    request: PluginProviderOAuthRequest,
    signal?: AbortSignal,
    expectedRuntimeId?: string,
  ): Promise<unknown> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded || loaded.disposing) {
      throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    }
    if (expectedRuntimeId && loaded.runtimeId !== expectedRuntimeId) {
      throw apiError("PLUGIN_UNLOADED", "provider OAuth plugin runtime changed");
    }
    this.assertPermission(loaded, "provider.oauth");
    const providers = (loaded.manifest.contributes?.providers ?? []) as PluginProviderContrib[];
    const provider = providers.find((entry) => entry.id === contributionId);
    if (!provider || provider.authKind !== "oauth") {
      throw apiError("PERMISSION_DENIED", "provider OAuth contribution is not declared");
    }
    if (request.providerId !== contributionId) {
      throw apiError("INVALID_ARGUMENT", "provider OAuth contribution does not match");
    }
    try {
      const value = await this.sendToChild(
        loaded,
        { t: "call", method: "provider.oauth", payload: request },
        PLUGIN_PROVIDER_OAUTH_TIMEOUT_MS,
        signal,
      );
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "provider OAuth plugin runtime changed");
      }
      let bytes = 0;
      try {
        bytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
      } catch {
        throw apiError("INVALID_ARGUMENT", "provider OAuth result must be JSON serializable");
      }
      if (bytes > 64 * 1024) {
        throw apiError("LIMIT_EXCEEDED", "provider OAuth result exceeds 64 KiB");
      }
      this.services.audit?.({
        pluginId,
        api: "provider.oauth",
        operation: request.operation,
        providerId: contributionId,
        ok: true,
        ts: Date.now(),
      });
      return value;
    } catch (error) {
      this.services.audit?.({
        pluginId,
        api: "provider.oauth",
        operation: request.operation,
        providerId: contributionId,
        ok: false,
        errorCode: (error as { code?: string } | null | undefined)?.code ?? "PLUGIN_OAUTH_FAILED",
        ts: Date.now(),
      });
      throw error;
    }
  }

  /**
   * Read a persisted declared variable without exposing the plugin's private
   * settings record. Host-rendered scenic destinations use this only after
   * validating the matching declaration themselves.
   */
  getThemeVariableValue(pluginId: string, themeId: string, name: string): unknown {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) return undefined;
    return this.readThemeVariableValues(loaded, themeId)[name];
  }

  async setScenicThemeBlur(pluginId: string, themeId: string, blur: number): Promise<void> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded || !loaded.permissions.has("ui.theme")) {
      throw apiError("PERMISSION_DENIED", "ui.theme");
    }
    await this.hostApi(loaded).themes.setVariables(themeId, { "--nexus-backdrop-blur": blur });
  }

  /** Manifest settings as the installed-plugin sheet reads them. Titles stay the author's language; plugin-owned UI localizes via `app.getLocale` / `appearance:changed` (ADR 0280). */
  async getPluginSettings(pluginId: string): Promise<PluginSettingDefinition[]> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    const values = await this.hostApi(loaded).plugin.getSettings();
    return this.settingsView(loaded, values);
  }

  /** Validate and persist user settings, then notify the plugin process. */
  async setPluginSettings(
    pluginId: string,
    partial: Record<string, unknown>,
  ): Promise<PluginSettingDefinition[]> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    if (!partial || typeof partial !== "object" || Array.isArray(partial)) {
      throw apiError("INVALID_ARGUMENT", "plugin settings must be an object");
    }
    const definitions = loaded.manifest.contributes?.settings ?? [];
    const definitionByKey = new Map(definitions.map((setting) => [setting.key, setting]));
    for (const [key, value] of Object.entries(partial)) {
      const definition = definitionByKey.get(key);
      if (!definition) throw apiError("INVALID_ARGUMENT", `unknown plugin setting: ${key}`);
      this.validateSettingValue(definition, value);
    }
    const current = await this.hostApi(loaded).plugin.getSettings();
    const next = { ...current, ...partial };
    await this.hostApi(loaded).plugin.setSettings(partial);
    loaded.child?.postMessage({
      t: "event",
      event: "plugin:settingsChanged",
      args: [next],
    });
    return this.settingsView(loaded, next);
  }

  private settingsView(
    loaded: LoadedPlugin,
    values: Record<string, unknown>,
  ): PluginSettingDefinition[] {
    return (loaded.manifest.contributes?.settings ?? []).map((setting) => ({
      key: setting.key,
      title: setting.title,
      ...(setting.description ? { description: setting.description } : {}),
      type: setting.type as PluginSettingDefinition["type"],
      ...(setting.default === undefined ? {} : { default: setting.default }),
      ...(setting.enum ? { enum: setting.enum } : {}),
      ...(setting.command ? { command: setting.command } : {}),
      scope: "plugin",
      value: values[setting.key] ?? setting.default,
    }));
  }

  private validateSettingValue(
    setting: PluginSettingContrib,
    value: unknown,
  ): void {
    switch (setting.type) {
      case "string":
        if (typeof value !== "string") throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a string`);
        return;
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a finite number`);
        }
        return;
      case "boolean":
        if (typeof value !== "boolean") throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a boolean`);
        return;
      case "json":
        try {
          if (JSON.stringify(value) === undefined) {
            throw new Error("not JSON serializable");
          }
        } catch {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be JSON serializable`);
        }
        return;
      case "select":
        if (!setting.enum?.some((option) => Object.is(option.value, value))) {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} has an invalid option`);
        }
        return;
      case "shortcut": {
        if (typeof value !== "string") {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a shortcut`);
        }
        const normalized = normalizeKeybinding(value);
        const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
        if (!normalized || !isAllowedKeybinding(normalized) || isReservedKeybinding(normalized, platform)) {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} has an invalid shortcut`);
        }
        return;
      }
      default:
        throw apiError("INVALID_ARGUMENT", `setting ${setting.key} has an unsupported type`);
    }
  }

  listLoaded(): LoadedPlugin[] {
    return [...this.loaded.values()];
  }

  drainToasts(): string[] {
    const t = this.toasts.map((x) => x.message);
    this.toasts = [];
    return t;
  }

  /**
   * Push a one-way host event to every loaded plugin process. Panel pages
   * receive the same names through `pluginBridge.on`; this is the process
   * half (spec 07 §5).
   */
  /** Session-scoped process-only execution events; never broadcast to panels. */
  deliverAgentEvent(payload: { sessionId: string }): void {
    this.deliverSubscribedEvent("desktop:agentEvent", payload);
  }

  deliverTurnEnded(payload: { sessionId: string; turnId: string; reason: "completed" | "aborted" | "error"; persisted?: boolean }): void {
    this.deliverSubscribedEvent("desktop:turnEnded", { ...payload, persisted: payload.persisted === true, reason: payload.persisted === true ? payload.reason : "unknown" });
  }

  private deliverSubscribedEvent(event: string, payload: { sessionId: string; reason?: string; persisted?: boolean }): void {
    for (const loaded of this.loaded.values()) {
      if ((loaded.disposing && !loaded.cleanupActive) || !loaded.permissions.has("desktop.control")) continue;
      for (const [subscriptionId, sessionId] of loaded.agentSubscriptions) {
        if (payload.sessionId !== sessionId) continue;
        try {
          loaded.child?.postMessage({ t: "event", event, args: [{ subscriptionId, ...payload }] });
        } catch {
          this.services.audit?.({ pluginId: loaded.manifest.id, api: "desktop.agentEvents.delivery",
            ok: false, errorCode: "PLUGIN_UNREACHABLE", ts: Date.now() });
        }
      }
    }
  }

  broadcastEvent(event: string, args: unknown[] = [], filter?: (pluginId: string) => boolean): void {
    for (const loaded of this.loaded.values()) {
      if (filter && !filter(loaded.manifest.id)) continue;
      if ((event === "session:turnStarted" || event === "session:userMessagePersisted") &&
          (!filter || loaded.disposing || !loaded.permissions.has("session.observe"))) continue;
      try {
        loaded.child?.postMessage({ t: "event", event, args });
      } catch (error) {
        // One unreachable recipient must not starve the rest of the fan-out. The
        // event is one-way: whoever is live still receives it.
        this.services.audit?.({
          pluginId: loaded.manifest.id,
          api: "plugin.event.error",
          ok: false,
          event,
          message: (error as Error).message,
          ts: Date.now(),
        });
      }
    }
  }
/**
   * Validate the manifest, start a dedicated host process and run `onLoad`
   * inside it. Contribution points arrive over RPC while `onLoad` runs; a
   * failure anywhere rolls the whole load back (spec 05 §7).
   */
  async loadFromPath(pluginPath: string, grantedPermissions?: string[], options: { development?: boolean } = {}): Promise<PluginManifest> {
    return loadFromPathImpl(this.internals, pluginPath, grantedPermissions, options);
  }


  /** Abort this session's invocations without affecting sibling sessions. */
  cancelSessionTools(sessionId: string, reason = "Session tool execution aborted"): void {
    this.toolInvocations.cancelSession(sessionId, reason);
    this.mcpCalls.cancelSession(sessionId);
  }
/** Deregister contributions, run `onUnload` in the child, then stop it. */
  async unload(pluginId: string): Promise<void> {
    return unloadImpl(this.internals, pluginId);
  }

/**
   * Watch a loaded development plugin so source edits reload it in place.
   *
   * The permission set recorded here is the ceiling for every later reload:
   * grants were approved against the manifest as it looked when the user chose
   * the folder, and no file edit may widen them.
   */
  watchDevPlugin(pluginId: string): void {
    watchDevPluginImpl(this.internals, pluginId);
  }


  isWatchingDevPlugin(pluginId: string): boolean {
    return this.watcher.isWatching(pluginId);
  }

  /**
   * The approval a development plugin is loaded under: the permission set and
   * the file scope the user accepted when they last reviewed it, or null when
   * the plugin is not watched. Both the hot reload and the manual reload measure
   * a manifest edit against this record, never against the manifest itself —
   * the manifest is the request, this is the answer.
   */
  devApproval(pluginId: string): { permissions: string[]; fs: PluginFsPolicy } | null {
    const dev = this.devPlugins.get(pluginId);
    return dev ? { permissions: [...dev.permissions], fs: dev.fs } : null;
  }

  /** Stop every watch; called on app quit alongside the other subsystems. */
  disposeWatchers(): void {
    this.watcher.disposeAll();
    this.devPlugins.clear();
  }
/**
   * Tear every plugin host down for app quit.
   *
   * Quitting kills the children either way; what this adds is that they go down
   * *as a shutdown*. `disposing` is set before anything else so the exits that
   * follow are not read as crashes — otherwise every quit ends in an error log,
   * an "unexpectedly stopped" toast, and a supervisor scheduling restarts into a
   * closing app.
   *
   * Plugins stop in parallel and the whole sequence is bounded: a wedged
   * `onUnload` must never be the reason the app appears to hang on quit.
   */
  async disposeAll(): Promise<void> {
    return disposeAllImpl(this.internals);
  }

/** Stop one plugin's services and run its unload hook, for `disposeAll`. */
  private async disposePlugin(loaded: LoadedPlugin): Promise<void> {
    return disposePluginImpl(this.internals, loaded);
  }

/**
   * Re-run a watched development plugin from disk.
   *
   * A manifest that now declares permissions outside the recorded ceiling stops
   * here: hot reload must never widen a permission set behind the gateway. The
   * plugin stays watched either way, so the edit that fixes a broken reload is
   * picked up like any other.
   */
  async reloadDevPlugin(pluginId: string): Promise<void> {
    return reloadDevPluginImpl(this.internals, pluginId);
  }


  async invokePanelBridge(
    pluginId: string,
    channel: string,
    payload?: Record<string, unknown>,
    context?: PluginPanelBridgeContext,
  ): Promise<unknown> {
    return this.toolInvocations.withoutContext(() => this.invokePanelWithoutToolContext(pluginId, channel, payload, context));
  }

  private async invokePanelWithoutToolContext(
    pluginId: string,
    channel: string,
    payload?: Record<string, unknown>,
    context?: PluginPanelBridgeContext,
  ): Promise<unknown> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    if (PANEL_SKILL_CHANNELS.has(channel)) {
      return this.sendToChild(
        loaded,
        {
          t: "call",
          method: "panel.invoke",
          payload: { channel, payload: payload ?? {} },
        },
        PLUGIN_PANEL_TIMEOUT_MS,
      );
    }
    const api = this.hostApi(loaded);
    switch (channel) {
      case "ui.showToast":
        await api.ui.showToast(String(payload?.message ?? ""), payload?.level as any);
        return { ok: true };
      case "ui.notify":
        await api.ui.notify({
          title: String(payload?.title ?? "Plugin"),
          body: payload?.body ? String(payload.body) : undefined,
        });
        return { ok: true };
      case "ui.getNotificationPermission":
        return api.ui.getNotificationPermission();
      case "ui.requestNotificationPermission":
        return api.ui.requestNotificationPermission();
      case "ui.showNativeNotification":
        return api.ui.showNativeNotification({
          title: String(payload?.title ?? "Plugin"),
          body: payload?.body ? String(payload.body) : undefined,
        });
      case "ui.closePanel":
        await api.ui.closePanel();
        return { ok: true };
      case "ui.revealView":
        await api.ui.revealView(payload as PluginRevealViewInput);
        return { ok: true };
      case "session.getActive":
        // A docked view follows the user's selection the same way a plugin
        // process does, and reads the same snapshot.
        return this.readActiveSession(loaded);
      case "fs.readText":
        return api.fs.readText(String(payload?.path ?? ""));
      case "fs.stat":
        return api.fs.stat(
          String(payload?.path ?? ""),
          typeof payload?.grantId === "string" ? payload.grantId : undefined,
        );
      case "fs.readRange":
        return api.fs.readRange(
          String(payload?.path ?? ""),
          Number(payload?.byteOffset),
          Number(payload?.length),
          typeof payload?.grantId === "string" ? payload.grantId : undefined,
        );
      case "fs.registerDropped":
        return this.registerDroppedFile(
          loaded,
          String(payload?.path ?? ""),
          context?.droppedPath,
        );
      case "fs.readPreview":
        return api.fs.readPreview(String(payload?.path ?? ""), pluginFsReadOptions(payload?.workspacePath));
      case "fs.openDefault":
        await api.fs.openDefault(String(payload?.path ?? ""));
        return { ok: true };
      case "fs.openInBrowser":
        await api.fs.openInBrowser(String(payload?.path ?? ""));
        return { ok: true };
      case "fs.reveal":
        await api.fs.reveal(String(payload?.path ?? ""));
        return { ok: true };
      case "fs.writeText":
        await api.fs.writeText(String(payload?.path ?? ""), String(payload?.content ?? ""));
        return { ok: true };
      case "fs.glob":
        return api.fs.glob(String(payload?.pattern ?? "*"));
      case "fs.list":
        return api.fs.list(String(payload?.path ?? ""), pluginFsReadOptions(payload?.workspacePath));
      // Deleting is not reachable from a panel; choosing a directory is, and
      // has to be, because a "pick a folder" button is panel UI by nature.
      case "fs.requestDirectory":
        return api.fs.requestDirectory();
      case "clipboard.readText":
        return api.clipboard.readText();
      case "clipboard.writeText":
        await api.clipboard.writeText(String(payload?.text ?? ""));
        return { ok: true };
      case "clipboard.getHistory":
        return api.clipboard.getHistory();
      case "shell.openExternal":
        await api.shell.openExternal(String(payload?.url ?? ""));
        return { ok: true };
      case "net.getCapabilities":
        return api.net.getCapabilities();
      case "net.fetch":
        return api.net.fetch({
          url: String(payload?.url ?? ""),
          method: payload?.method ? String(payload.method) : undefined,
          headers: (payload?.headers as Record<string, string> | undefined) ?? undefined,
          body: payload?.body ? String(payload.body) : undefined,
          timeoutMs: typeof payload?.timeoutMs === "number" ? payload.timeoutMs : undefined,
          redirect: payload?.redirect,
        });
      case "plugin.getSettings":
        return api.plugin.getSettings();
      case "app.getAppearance":
        return api.app.getAppearance();
      case "app.setTheme":
        await api.app.setTheme(String(payload?.themeId ?? ""));
        return { ok: true };
      case "themes.upsert":
        await api.themes.upsert({
          id: String(payload?.id ?? ""),
          label: String(payload?.label ?? ""),
          base: payload?.base === "light" ? "light" : "dark",
          css: String(payload?.css ?? ""),
        });
        return { ok: true };
      case "themes.remove":
        await api.themes.remove(String(payload?.themeId ?? payload?.id ?? ""));
        return { ok: true };
      case "themes.list":
        return api.themes.list();
      case "themes.setVariables":
        await api.themes.setVariables(
          String(payload?.themeId ?? ""),
          (payload?.values as Record<string, number | string> | undefined) ?? {},
        );
        return { ok: true };
      case "workspace.get":
        return api.workspace.get();
      case "projects.list":
        return api.projects.list();
      case "models.list":
        this.assertPermission(loaded, "models.list");
        return this.dispatchHostCall(loaded, "models.list", []);
      case "browser.navigate":
        return this.invokeBrowser(loaded, "navigate", payload);
      case "browser.action":
        return this.invokeBrowser(loaded, "action", payload);
      case "browser.setBounds":
        return this.invokeBrowser(loaded, "setBounds", payload);
      case "browser.setVisible":
        return this.invokeBrowser(loaded, "setVisible", payload);
      case "browser.getState":
        return this.invokeBrowser(loaded, "getState", payload);
      case "browser.openExternal":
        return this.invokeBrowser(loaded, "openExternal", payload);
      case "browser.snapshot":
        return this.invokeBrowser(loaded, "snapshot", payload);
      case "browser.screenshot":
        return this.invokeBrowser(loaded, "screenshot", payload);
      case "browser.click":
        return this.invokeBrowser(loaded, "click", payload);
      case "browser.fill":
        return this.invokeBrowser(loaded, "fill", payload);
      case "browser.evaluate":
        return this.invokeBrowser(loaded, "evaluate", payload);
      case "browser.console":
        return this.invokeBrowser(loaded, "console", payload);
      case "browser.cdp":
        return this.invokeBrowser(loaded, "cdp", payload);
      default:
        // The panel is the plugin's own UI: any channel the host does not
        // implement itself is forwarded to the plugin's onPanelInvoke so
        // plugins can define their own panel↔main-process channels
        // (e.g. the domain manager's "domain.sync" data bridge).
        return this.sendToChild(
          loaded,
          {
            t: "call",
            method: "panel.invoke",
            payload: { channel, payload: payload ?? {} },
          },
          PLUGIN_PANEL_TIMEOUT_MS,
        );
    }
  }
// --- plugin host process plumbing -------------------------------------
  private sendToChild(loaded: LoadedPlugin, message: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    return sendToChildImpl(this.internals, loaded, message, timeoutMs, signal);
  }

  private handleChildMessage(loaded: LoadedPlugin, message: any): void {
    handleChildMessageImpl(this.internals, loaded, message);
  }


  /**
   * The broker: every plugin API call crosses here, so the permission gateway
   * and the allowlist run in the host, never in plugin-controlled code.
   */
  private async dispatchHostCall(
    loaded: LoadedPlugin,
    api: string,
    args: unknown[],
  ): Promise<unknown> {
    return dispatchHostCallImpl.call(this.internals, loaded, api, args);
  }
  private handleChildExit(loaded: LoadedPlugin, code: number): void {
    handleChildExitImpl(this.internals, loaded, code);
  }

/**
   * A crashed host process takes its resident services down with it. Restart it
   * with exponential backoff, and after `MAX_SERVICE_RESTARTS` leave the plugin
   * down rather than spin forever — the failed state is what the user sees.
   */
  private superviseCrash(loaded: LoadedPlugin, code: number): void {
    superviseCrashImpl(this.internals, loaded, code);
  }

  private async restartAfterCrash(loaded: LoadedPlugin, attempt: number): Promise<void> {
    return restartAfterCrashImpl(this.internals, loaded, attempt);
  }


  private rejectPending(loaded: LoadedPlugin, error: Error): void {
    for (const entry of loaded.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    loaded.pending.clear();
  }

  /**
   * Index `contributes.globalShortcuts` after load. The declarative path only
   * takes accelerators whose command the plugin has actually registered in
   * this session: a shortcut that cannot reach its own command would be dead
   * weight in the registry, and refusing it keeps `listGlobalShortcuts` from
   * reporting a binding that does nothing. A refusal never fails the load.
   */
  private registerDeclaredShortcuts(loaded: LoadedPlugin): void {
    const registry = this.services.pluginShortcuts;
    const declared = loaded.manifest.contributes?.globalShortcuts ?? [];
    if (!registry || declared.length === 0) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("keyboard.globalShortcut")) {
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.register",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        ts: Date.now(),
      });
      return;
    }
    for (const entry of declared) {
      if (!entry.default) continue;
      if (this.commands.get(entry.command)?.pluginId !== pluginId) {
        this.services.audit?.({
          pluginId,
          api: "keyboard.globalShortcut.register",
          ok: false,
          errorCode: "NOT_FOUND",
          ts: Date.now(),
          command: entry.command,
        });
        continue;
      }
      this.registerShortcut(loaded, {
        id: entry.id,
        accelerator: entry.default,
        command: entry.command,
      });
    }
  }

  /**
   * The one registration path for both the declarative contribution and
   * `pi.keyboard.registerGlobalShortcut`. The registry decides conflicts; this
   * method adds the ownership check, the audit entry, and the result shape.
   */
  private registerShortcut(
    loaded: LoadedPlugin,
    request: { id: string; accelerator: string; command: string },
  ): {
    id: string;
    accelerator: string;
    command: string;
    registered: boolean;
    error?: string;
  } {
    const pluginId = loaded.manifest.id;
    const registry = this.services.pluginShortcuts;
    if (!registry) {
      throw apiError("UNSUPPORTED", "global shortcuts are unavailable in this host");
    }
    if (!request.id) throw apiError("INVALID_ARGUMENT", "shortcut.id is required");
    if (!request.accelerator) {
      throw apiError("INVALID_ARGUMENT", "shortcut.accelerator is required");
    }
    if (!request.command) {
      throw apiError("INVALID_ARGUMENT", "shortcut.command is required");
    }
    // A shortcut is not a way around command ownership: only the plugin's own
    // commands are reachable, exactly as in the command palette.
    if (this.commands.get(request.command)?.pluginId !== pluginId) {
      throw apiError(
        "INVALID_ARGUMENT",
        `shortcut command is not registered by this plugin: ${request.command}`,
      );
    }
    try {
      const entry = registry.register({
        pluginId,
        id: request.id,
        accelerator: request.accelerator,
        command: request.command,
      });
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.register",
        ok: true,
        ts: Date.now(),
        accelerator: entry.accelerator,
        command: entry.command,
      });
      return {
        id: entry.id,
        accelerator: entry.accelerator,
        command: entry.command,
        registered: true,
      };
    } catch (error) {
      // A refused registration is an answer, not an exception: the plugin gets
      // the code so it can fall back to another accelerator.
      const code =
        error instanceof PluginShortcutError ? error.code : "SHORTCUT_UNAVAILABLE";
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.register",
        ok: false,
        errorCode: code,
        ts: Date.now(),
        accelerator: request.accelerator,
        command: request.command,
      });
      return {
        id: request.id,
        accelerator: request.accelerator,
        command: request.command,
        registered: false,
        error: code,
      };
    }
  }

  /**
   * Host-called when the operating system reports a registered accelerator.
   * Only the owner's own command is reachable, and a failure is audited: a
   * system-wide key that silently does nothing is worse than a logged error.
   */
  async triggerPluginShortcut(entry: PluginShortcutEntry): Promise<void> {
    const command = this.commands.get(entry.command);
    if (!command || command.pluginId !== entry.pluginId) {
      this.services.audit?.({
        pluginId: entry.pluginId,
        api: "keyboard.globalShortcut.trigger",
        ok: false,
        errorCode: "NOT_FOUND",
        ts: Date.now(),
        command: entry.command,
      });
      return;
    }
    try {
      await command.run();
    } catch (error) {
      this.services.audit?.({
        pluginId: entry.pluginId,
        api: "keyboard.globalShortcut.trigger",
        ok: false,
        errorCode: (error as PluginApiError).code ?? "PLUGIN_ERROR",
        ts: Date.now(),
        command: entry.command,
      });
    }
  }

  private clearContributions(pluginId: string): void {
    for (const [id, cmd] of this.commands) {
      if (cmd.pluginId === pluginId) this.commands.delete(id);
    }
    for (const [name, tool] of this.tools) {
      if (tool.pluginId === pluginId) this.tools.delete(name);
    }
    for (const [protocol, adapter] of this.speechAdapters) {
      if (adapter.pluginId === pluginId) this.speechAdapters.delete(protocol);
    }
    for (const [id, skill] of this.skills) {
      if (skill.pluginId === pluginId) this.skills.delete(id);
    }
    let droppedExtension = false;
    for (const [id, extension] of this.agentExtensions) {
      if (extension.pluginId === pluginId) {
        this.agentExtensions.delete(id);
        droppedExtension = true;
      }
    }
    if (droppedExtension) this.services.agentExtensionsChanged?.();
    for (const [id, theme] of this.themes) {
      if (theme.pluginId === pluginId) this.themes.delete(id);
    }
    // A gone plugin must stop serving its assets; the handler resolves through
    // this map only, so clearing it revokes every `plugin-asset:` URL at once.
    this.themeAssets.delete(pluginId);
    this.themeAssetGroups.delete(pluginId);
    // Closing the client kills the stdio child / drops the HTTP session, so a
    // disabled plugin leaves no process behind.
    for (const client of this.mcpClients.get(pluginId) ?? []) {
      try {
        client.close();
      } catch {
        // Teardown is best effort; a wedged transport must not block unload.
      }
    }
    this.mcpClients.delete(pluginId);
    // A gone plugin cannot receive: drop its routes so publishers stop paying
    // the fan-out cost, and reset its publish window.
    for (const [id, subscription] of this.busSubscriptions) {
      if (subscription.pluginId === pluginId) this.busSubscriptions.delete(id);
    }
    this.busRate.delete(pluginId);
    // A system-wide accelerator outlives every renderer, so it is released on
    // the same path that clears commands — disable, unload, and crash alike.
    this.services.pluginShortcuts?.releasePlugin(pluginId);
    // Same for a real-time connection: the host owns the socket, so a plugin
    // that is gone keeps neither the connection nor the frames still arriving.
    this.services.pluginSockets?.releasePlugin(pluginId);
  }

  /**
   * Index `contributes.skills` after the plugin loaded. Skills are declarative
   * (no code runs), so the manifest is the whole source of truth; the child
   * process is not consulted.
   *
   * Skills predate the permission gate, so a plugin that declares them without
   * `agent.prompt.inject` still loads — it just teaches the agent nothing.
   */
  /**
   * Index `contributes.agentExtensions`. The modules are loaded by the agent
   * sidecar at the next turn, so this only validates paths and records
   * ownership. Without `agent.extension` the plugin loads but contributes no
   * module, mirroring how skills behave without `agent.prompt.inject`.
   */
  private registerAgentExtensions(loaded: LoadedPlugin): void {
    const declared = loaded.manifest.contributes?.agentExtensions ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("agent.extension")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.agentExtensions.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: declared.length,
        ts: Date.now(),
      });
      return;
    }
    let changed = false;
    for (const relative of declared) {
      const entry = resolveInsidePlugin(loaded.path, String(relative ?? "").trim());
      if (!entry || !existsSync(entry)) {
        this.services.audit?.({
          pluginId,
          api: "plugin.agentExtensions.skipped",
          ok: false,
          errorCode: "NOT_FOUND",
          ts: Date.now(),
        });
        continue;
      }
      let id = entry;
      try {
        id = realpathSync(entry);
      } catch {
        // Fall back to the resolved path; the sidecar reports a load error.
      }
      this.agentExtensions.set(id, {
        id,
        pluginId,
        pluginName: loaded.manifest.name,
        entry,
        root: loaded.path,
      });
      changed = true;
    }
    if (changed) this.services.agentExtensionsChanged?.();
  }

  private registerSkills(loaded: LoadedPlugin): void {
    const declared = loaded.manifest.contributes?.skills ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("agent.prompt.inject")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.skills.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: declared.length,
        ts: Date.now(),
      });
      return;
    }

    let accepted = 0;
    for (const entry of declared) {
      if (accepted >= MAX_SKILLS_PER_PLUGIN) {
        this.services.audit?.({
          pluginId,
          api: "plugin.skills.skipped",
          ok: false,
          errorCode: "LIMIT_EXCEEDED",
          count: declared.length - accepted,
          ts: Date.now(),
        });
        break;
      }
      const contrib: PluginSkillContrib =
        typeof entry === "string" ? { path: entry } : entry;
      const relative = String(contrib.path ?? "").trim();
      if (!relative) continue;
      const skillPath = resolveInsidePlugin(loaded.path, relative);
      if (!skillPath || !existsSync(skillPath)) {
        this.skipSkill(pluginId, relative, "NOT_FOUND");
        continue;
      }
      let raw: string;
      try {
        const stats = statSync(skillPath);
        if (stats.size > MAX_SKILL_BYTES) {
          this.skipSkill(pluginId, relative, "TOO_LARGE");
          continue;
        }
        raw = readFileSync(skillPath, "utf8");
      } catch {
        this.skipSkill(pluginId, relative, "READ_FAILED");
        continue;
      }
      const parsed = parseSkillFrontmatter(raw);
      if (!parsed.body) {
        this.skipSkill(pluginId, relative, "EMPTY");
        continue;
      }
      const skillId = String(contrib.id ?? "").trim() || skillIdFromPath(relative);
      const id = pluginSkillId(pluginId, skillId);
      if (this.skills.has(id)) {
        this.skipSkill(pluginId, relative, "DUPLICATE");
        continue;
      }
      const description = (contrib.description ?? parsed.description ?? "").trim();
      this.skills.set(id, {
        id,
        pluginId,
        skillId,
        name: (contrib.name ?? parsed.name ?? skillId).trim() || skillId,
        description:
          description.length > MAX_SKILL_DESCRIPTION_CHARS
            ? `${description.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1).trimEnd()}…`
            : description,
        path: skillPath,
        bytes: Buffer.byteLength(raw, "utf8"),
      });
      accepted += 1;
    }
    if (accepted) {
      this.services.audit?.({
        pluginId,
        api: "plugin.skills.register",
        ok: true,
        count: accepted,
        ts: Date.now(),
      });
    }
  }

  private skipSkill(pluginId: string, path: string, errorCode: string): void {
    this.services.audit?.({
      pluginId,
      api: "plugin.skills.skipped",
      ok: false,
      errorCode,
      path,
      ts: Date.now(),
    });
  }

  /**
   * Index `contributes.themes`. Like skills this is declarative, but the CSS is
   * read and sanitized here so a bad sheet never reaches the renderer: the
   * shell injects the stored text with no further filtering.
   */
  private registerThemes(loaded: LoadedPlugin): void {
    const declared = loaded.manifest.contributes?.themes ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("ui.theme")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.themes.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: declared.length,
        ts: Date.now(),
      });
      return;
    }

    // The native window background is a separate grant: a plugin may contribute
    // themes and ask for neither, and a plugin that asked without the grant is
    // audited rather than silently ignored.
    const windowAppearanceDeclared =
      loaded.manifest.contributes?.windowAppearance !== undefined;
    const windowBackground = loaded.permissions.has("ui.window.appearance")
      ? resolveWindowBackground(loaded.manifest.contributes?.windowAppearance)
      : undefined;
    const windowCornerRadius = loaded.permissions.has("ui.window.appearance")
      ? resolveWindowCornerRadius(loaded.manifest.contributes?.windowAppearance)
      : undefined;
    if (windowAppearanceDeclared && !loaded.permissions.has("ui.window.appearance")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.themes.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        message: "contributes.windowAppearance requires ui.window.appearance",
        ts: Date.now(),
      });
    }

    let accepted = 0;
    for (const contrib of declared) {
      const themeId = String(contrib?.id ?? "").trim();
      const relative = String(contrib?.path ?? "").trim();
      if (!themeId || !relative) continue;
      if (!THEME_LOCAL_ID_PATTERN.test(themeId)) {
        this.skipTheme(pluginId, themeId, "INVALID_ID");
        continue;
      }
      const cssPath = resolveInsidePlugin(loaded.path, relative);
      if (!cssPath || !existsSync(cssPath)) {
        this.skipTheme(pluginId, themeId, "NOT_FOUND");
        continue;
      }
      let raw: string;
      try {
        raw = readFileSync(cssPath, "utf8");
      } catch {
        this.skipTheme(pluginId, themeId, "READ_FAILED");
        continue;
      }
      // Declared assets are the only relative references this theme may make;
      // each one is rewritten to the host scheme so the sheet never carries a
      // path the renderer would resolve itself.
      const assets = resolveThemeAssets(loaded.path, contrib.assets ?? []);
      if (assets.dropped) {
        this.skipTheme(
          pluginId,
          themeId,
          "INVALID_ASSET",
          `${assets.dropped} declared asset(s) ignored`,
        );
      }
      const sanitized = sanitizeThemeCss(raw, THEME_CSS_MAX_BYTES, (target) => {
        const normalized = normalizeThemeAssetPath(target);
        if (!normalized || !assets.files.has(normalized)) return null;
        return themeAssetUrl(pluginId, normalized);
      });
      if (!sanitized.ok) {
        this.skipTheme(pluginId, themeId, "INVALID_CSS", sanitized.error);
        continue;
      }
      const id = pluginThemeId(pluginId, themeId);
      if (this.themes.has(id)) {
        this.skipTheme(pluginId, themeId, "DUPLICATE");
        continue;
      }
      // The registry is per plugin and the resolver above is per theme: a sheet
      // only reaches its own declarations, while the handler can serve any
      // asset this plugin is allowed to have.
      let registry = this.themeAssets.get(pluginId);
      if (!registry) {
        registry = new Map();
        this.themeAssets.set(pluginId, registry);
      }
      for (const [assetPath, absolute] of assets.files) registry.set(assetPath, absolute);
      let assetGroups = this.themeAssetGroups.get(pluginId);
      if (!assetGroups) {
        assetGroups = new Map();
        this.themeAssetGroups.set(pluginId, assetGroups);
      }
      assetGroups.set(themeId, new Map(assets.files));
      this.themes.set(id, {
        id,
        pluginId,
        themeId,
        label: String(contrib.label ?? "").trim() || themeId,
        base: contrib.base === "light" ? "light" : "dark",
        css: sanitized.css,
        ...(contrib.variables?.length
          ? { variablesCss: this.themeVariablesCss(loaded, id, contrib.variables) }
          : {}),
        ...(windowBackground ? { windowBackground } : {}),
        ...(windowCornerRadius !== undefined ? { windowCornerRadius } : {}),
      });
      accepted += 1;
    }
    if (accepted) {
      this.services.audit?.({
        pluginId,
        api: "plugin.themes.register",
        ok: true,
        count: accepted,
        ts: Date.now(),
      });
    }
  }

  private themeVariablesCss(
    loaded: LoadedPlugin,
    themeId: string,
    declarations: readonly PluginThemeVariableContrib[],
  ): string {
    const values = this.readThemeVariableValues(loaded, themeId);
    try {
      return formatPluginThemeVariables(
        themeId,
        declarations,
        normalizePluginThemeVariableValues(declarations, values),
      );
    } catch {
      // An old/corrupt private record cannot make a declared theme unavailable.
      return formatPluginThemeVariables(
        themeId,
        declarations,
        normalizePluginThemeVariableValues(declarations, {}),
      );
    }
  }

  private readThemeVariableValues(loaded: LoadedPlugin, themeId: string): Record<string, unknown> {
    try {
      const file = join(this.pluginDataDir(loaded.manifest.id), "settings.json");
      const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      const all = settings?.[THEME_VARIABLES_SETTINGS_KEY];
      return all && typeof all === "object" && !Array.isArray(all) && all[themeId] && typeof all[themeId] === "object"
        ? all[themeId] as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }

  private skipTheme(
    pluginId: string,
    themeId: string,
    errorCode: string,
    message?: string,
  ): void {
    this.services.audit?.({
      pluginId,
      api: "plugin.themes.skipped",
      ok: false,
      errorCode,
      themeId,
      ...(message ? { message } : {}),
      ts: Date.now(),
    });
  }

  /**
   * Connect the plugin's declared MCP servers and publish their tools under the
   * plugin's own namespace, so they travel the existing `plugin_*` tool path
   * with no extra routing (ADR 0038).
   *
   * A server that fails to answer is audited and contributes no tools; the
   * plugin still loads, and the next tool call retries the handshake.
   */
  private async registerMcpServers(loaded: LoadedPlugin): Promise<void> {
    const declared = loaded.manifest.contributes?.mcpServers ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    // Credentials come from the plugin's own settings, never from host env.
    let settings: Record<string, unknown> = {};
    try {
      settings = await this.hostApi(loaded).plugin.getSettings();
    } catch {
      settings = {};
    }

    const clients: McpServerClient[] = [];
    for (const raw of declared) {
      if (clients.length >= MAX_MCP_SERVERS_PER_PLUGIN) {
        this.services.audit?.({
          pluginId,
          api: "plugin.mcp.skipped",
          ok: false,
          errorCode: "LIMIT_EXCEEDED",
          count: declared.length - clients.length,
          ts: Date.now(),
        });
        break;
      }
      const parsed = validateMcpServer(raw);
      if (!parsed.ok) {
        this.skipMcpServer(pluginId, String((raw as { id?: unknown })?.id ?? ""), "PLUGIN_INVALID", parsed.error);
        continue;
      }
      const server = parsed.server;
      const permission =
        server.transport === "stdio" ? "mcp.server.local" : "mcp.server.remote";
      if (!loaded.permissions.has(permission)) {
        this.skipMcpServer(pluginId, server.id, "PERMISSION_DENIED", `missing ${permission}`);
        continue;
      }
      // An http MCP endpoint is an outbound channel like any other, so it
      // answers to the same egress decision as pi.net.fetch: the allowlist,
      // plus the install-time net.anyHost grant.
      if (server.transport === "http") {
        const url = String(server.url ?? "");
        if (!isNetUrlAllowedWithGrant(url, this.netEgressGrant(loaded))) {
          this.skipMcpServer(
            pluginId,
            server.id,
            "PERMISSION_DENIED",
            `endpoint not in manifest.net.domains: ${url}`,
          );
          continue;
        }
      }
      const refs = resolveMcpRefs(
        server.transport === "stdio" ? server.env : server.headers,
        settings,
      );
      if (!refs.ok) {
        this.skipMcpServer(pluginId, server.id, "CONFIG_MISSING", refs.error);
        continue;
      }

      const client = new McpServerClient({
        pluginId,
        rootPath: loaded.path,
        server,
        values: refs.values,
        audit: this.services.audit,
        ...this.services.mcp,
        // Re-check every redirect, not only the manifest's initial endpoint.
        assertUrlAllowed: (url) => this.assertEgress(loaded, url, "plugin.mcp.redirect"),
      });
      clients.push(client);
      let tools: Awaited<ReturnType<McpServerClient["connect"]>> = [];
      try {
        tools = await client.connect();
      } catch {
        // The client already audited the failure; leave the server toolless.
        continue;
      }
      for (const tool of tools) {
        const name = pluginMcpToolKey(server.id, tool.name);
        const fullName = pluginToolName(pluginId, name);
        this.tools.set(fullName, {
          fullName,
          pluginId,
          name,
          description:
            tool.description ?? `${server.label ?? server.id} tool "${tool.name}" (MCP)`,
          // Remote code the desktop cannot inspect; never silently auto-approved.
          risk: "medium",
          schema: tool.inputSchema,
          execute: async (toolArgs, ctx) => this.mcpCalls.run(
            ctx?.sessionId,
            (signal) => client.callTool(tool.name, toolArgs, signal),
            ctx?.signal,
          ),
        });
      }
    }
    if (clients.length) this.mcpClients.set(pluginId, clients);
  }

  private skipMcpServer(
    pluginId: string,
    serverId: string,
    errorCode: string,
    message?: string,
  ): void {
    this.services.audit?.({
      pluginId,
      api: "plugin.mcp.skipped",
      ok: false,
      errorCode,
      serverId,
      ...(message ? { message } : {}),
      ts: Date.now(),
    });
  }

  /** Declared resident services, capped so one plugin cannot hold many workers. */
  private declaredServices(loaded: LoadedPlugin): PluginServiceContrib[] {
    const declared = loaded.manifest.contributes?.services ?? [];
    return declared.slice(0, MAX_SERVICES_PER_PLUGIN);
  }
/**
   * Start the plugin's resident services once `onLoad` returned, so the plugin
   * has had its chance to call `pi.services.register` (spec 07 §5).
   *
   * A service that refuses to start is marked failed and left alone: the plugin
   * itself stays loaded, because its commands and tools may still work.
   */
  private async startServices(loaded: LoadedPlugin): Promise<void> {
    return startServicesImpl(this.internals, loaded);
  }

/** Ask the child to stop its services, then forget them: the plugin is going. */
  private async stopServices(loaded: LoadedPlugin): Promise<void> {
    return stopServicesImpl(this.internals, loaded);
  }

  private markServices(loaded: LoadedPlugin, state: PluginServiceStatus["state"], restarts: number, message?: string): void {
    markServicesImpl(this.internals, loaded, state, restarts, message);
  }


  private setServiceState(status: Omit<PluginServiceStatus, "updatedAt">): void {
    const next: PluginServiceStatus = { ...status, updatedAt: Date.now() };
    this.serviceStates.set(serviceStateKey(status.pluginId, status.serviceId), next);
    this.services.onServiceChange?.(next);
  }

  private scheduleHealthyReset(pluginId: string): void {
    const record = this.restarts.get(pluginId);
    if (!record) return;
    if (record.healthy) clearTimeout(record.healthy);
    record.healthy = setTimeout(() => {
      this.restarts.delete(pluginId);
    }, SERVICE_HEALTHY_MS);
    // Supervision must never be the reason the process stays alive.
    record.healthy.unref?.();
  }

  private cancelRestarts(pluginId: string): void {
    const record = this.restarts.get(pluginId);
    if (!record) return;
    if (record.timer) clearTimeout(record.timer);
    if (record.healthy) clearTimeout(record.healthy);
    this.restarts.delete(pluginId);
  }

  /**
   * Fan one message out to the plugins subscribed to its topic (spec 07 §3).
   *
   * The publisher is excluded: a plugin talking to itself needs no bus, and
   * echoing its own messages back is a surprising default. Delivery is
   * fire-and-forget — a slow or wedged subscriber must never stall the sender.
   */
  private async busPublish(
    loaded: LoadedPlugin,
    topic: unknown,
    payload?: unknown,
  ): Promise<{ ok: true; delivered: number }> {
    const pluginId = loaded.manifest.id;
    this.assertPermission(loaded, "bus.publish");
    const name = String(topic ?? "");
    if (!isValidBusTopic(name)) {
      throw apiError("INVALID_ARGUMENT", `invalid bus topic: ${name}`);
    }
    if (!busTopicAllowed(loaded.manifest.contributes?.bus?.publish, name)) {
      this.auditBus(pluginId, "bus.publish", false, name, "TOPIC_NOT_DECLARED");
      throw apiError("PERMISSION_DENIED", `topic not declared for publish: ${name}`);
    }
    let encoded: string;
    try {
      encoded = JSON.stringify(payload ?? null);
    } catch {
      throw apiError("INVALID_ARGUMENT", "bus payload is not serializable");
    }
    if (Buffer.byteLength(encoded, "utf8") > MAX_BUS_PAYLOAD_BYTES) {
      this.auditBus(pluginId, "bus.publish", false, name, "PAYLOAD_TOO_LARGE");
      throw apiError("INVALID_ARGUMENT", "bus payload too large");
    }
    if (this.busRateExceeded(pluginId)) {
      this.auditBus(pluginId, "bus.publish", false, name, "RATE_LIMITED");
      throw apiError("RATE_LIMITED", "bus publish rate exceeded");
    }

    const message = {
      topic: name,
      from: pluginId,
      payload: payload ?? undefined,
      at: new Date().toISOString(),
    };
    let delivered = 0;
    for (const subscription of this.busSubscriptions.values()) {
      if (subscription.pluginId === pluginId) continue;
      if (!matchesBusTopic(subscription.pattern, name)) continue;
      const target = this.loaded.get(subscription.pluginId);
      if (!target?.child || target.disposing) continue;
      try {
        target.child.postMessage({
          t: "event",
          event: "bus.message",
          subscriptionId: subscription.id,
          message,
        });
        delivered += 1;
      } catch {
        // The subscriber is going away; its subscription dies with it.
      }
    }
    this.services.audit?.({
      pluginId,
      api: "plugin.bus.publish",
      ok: true,
      topic: name,
      delivered,
      ts: Date.now(),
    });
    return { ok: true, delivered };
  }

  private async busSubscribe(
    loaded: LoadedPlugin,
    pattern: unknown,
  ): Promise<{ subscriptionId: string; pattern: string }> {
    const pluginId = loaded.manifest.id;
    this.assertPermission(loaded, "bus.subscribe");
    const name = String(pattern ?? "");
    if (!isValidBusTopicPattern(name)) {
      throw apiError("INVALID_ARGUMENT", `invalid bus topic pattern: ${name}`);
    }
    if (!busSubscribeAllowed(loaded.manifest.contributes?.bus?.subscribe, name)) {
      this.auditBus(pluginId, "bus.subscribe", false, name, "TOPIC_NOT_DECLARED");
      throw apiError("PERMISSION_DENIED", `topic not declared for subscribe: ${name}`);
    }
    let held = 0;
    for (const subscription of this.busSubscriptions.values()) {
      if (subscription.pluginId === pluginId) held += 1;
    }
    if (held >= MAX_BUS_SUBSCRIPTIONS_PER_PLUGIN) {
      this.auditBus(pluginId, "bus.subscribe", false, name, "LIMIT_EXCEEDED");
      throw apiError("LIMIT_EXCEEDED", "too many bus subscriptions");
    }
    const id = `bus${this.nextBusSubscription++}`;
    this.busSubscriptions.set(id, { id, pluginId, pattern: name });
    this.auditBus(pluginId, "bus.subscribe", true, name);
    return { subscriptionId: id, pattern: name };
  }

  private async busUnsubscribe(
    loaded: LoadedPlugin,
    subscriptionId: unknown,
  ): Promise<{ ok: true }> {
    const id = String(subscriptionId ?? "");
    const subscription = this.busSubscriptions.get(id);
    // Only the owner may drop a subscription, and dropping twice is fine.
    if (subscription && subscription.pluginId === loaded.manifest.id) {
      this.busSubscriptions.delete(id);
      this.auditBus(loaded.manifest.id, "bus.unsubscribe", true, subscription.pattern);
    }
    return { ok: true };
  }

  /** Rolling publish window per plugin; the first publish opens the window. */
  private busRateExceeded(pluginId: string): boolean {
    const now = Date.now();
    const record = this.busRate.get(pluginId);
    if (!record || now - record.windowStart >= BUS_RATE_WINDOW_MS) {
      this.busRate.set(pluginId, { windowStart: now, count: 1 });
      return false;
    }
    record.count += 1;
    return record.count > MAX_BUS_PUBLISH_PER_WINDOW;
  }

  private auditBus(
    pluginId: string,
    api: string,
    ok: boolean,
    topic: string,
    errorCode?: string,
  ): void {
    this.services.audit?.({
      pluginId,
      api: `plugin.${api}`,
      ok,
      topic,
      ...(errorCode ? { errorCode } : {}),
      ts: Date.now(),
    });
  }

  /**
   * The plugin's egress allowlist. A malformed `net.domains` degrades to "no
   * egress" rather than "all egress": validateManifest already rejects it at
   * install, so reaching this fallback means the manifest changed underneath us.
   */
  private netDomains(loaded: LoadedPlugin): string[] {
    const parsed = parseNetDomains(loaded.manifest.net?.domains);
    return parsed.ok ? (parsed.domains ?? []) : [];
  }

  /**
   * The plugin's egress decision input: its allowlist plus whether the user
   * granted `net.anyHost` at install. One shape for every chokepoint so the
   * grant means the same thing everywhere.
   */
  private netEgressGrant(loaded: LoadedPlugin): PluginNetEgressGrant {
    return {
      domains: this.netDomains(loaded),
      anyHost: loaded.permissions.has("net.anyHost"),
    };
  }

  /**
   * Confine one outbound URL to the allowlist. Reading a secret only becomes a
   * leak when it can leave, so every host-owned egress path funnels through
   * here — an undeclared `net.domains` means nothing leaves at all, unless the
   * install-time `net.anyHost` grant lifted the allowlist.
   */
  private assertEgress(loaded: LoadedPlugin, url: string, api: string): void {
    const grant = this.netEgressGrant(loaded);
    if (isNetUrlAllowedWithGrant(url, grant)) return;
    this.refuseEgress(loaded, url, api, grant.domains);
  }

  /**
   * The socket half of the same check: `ws` and `wss` are admissible schemes,
   * the allowlist and the audit entry are identical, and refusing here means
   * the transport never opens a connection to an undeclared host.
   */
  private assertSocketEgress(loaded: LoadedPlugin, url: string): void {
    const grant = this.netEgressGrant(loaded);
    if (isNetSocketUrlAllowedWithGrant(url, grant)) return;
    this.refuseEgress(loaded, url, "net.websocket.connect", grant.domains);
  }

  /** One refusal path for both schemes: same audit shape, same message. */
  private refuseEgress(
    loaded: LoadedPlugin,
    url: string,
    api: string,
    domains: readonly string[],
  ): void {
    let host = url;
    try {
      host = new URL(url).hostname || url;
    } catch {
      // Keep the raw value; the audit entry is more useful than a parse error.
    }
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api,
      ok: false,
      errorCode: "PERMISSION_DENIED",
      url,
      ts: Date.now(),
    });
    throw apiError(
      "PERMISSION_DENIED",
      domains.length
        ? `host not in manifest.net.domains: ${host}`
        : `plugin declares no manifest.net.domains; ${host} is unreachable`,
    );
  }

  /**
   * Forward one socket event to the plugin that owns the socket, when it is
   * still loaded. A frame that arrives after unload is dropped rather than
   * queued for a process that no longer exists.
   */
  deliverSocketEvent(pluginId: string, event: PluginSocketEvent): void {
    const loaded = this.loaded.get(pluginId);
    if (!loaded?.child) return;
    // Addressed to the owner only: frames are one plugin's data and must never
    // reach another plugin's process, which a fan-out would do.
    try {
      loaded.child.postMessage({
        t: "event",
        event: `net:websocket:${event.type}`,
        args: [event],
      });
    } catch (error) {
      this.services.audit?.({
        pluginId,
        api: "net.websocket.deliver",
        ok: false,
        errorCode: "PLUGIN_UNREACHABLE",
        message: (error as Error).message,
        ts: Date.now(),
      });
    }
  }

  private inFlightTool(pluginId: string): PluginToolInvocation | undefined {
    const loaded = this.loaded.get(pluginId);
    return loaded ? this.toolInvocations.current(loaded) : undefined;
  }

  private completeRateExceeded(pluginId: string): boolean {
    const now = Date.now();
    const current = this.completeRate.get(pluginId);
    if (!current || now - current.windowStart >= COMPLETE_RATE_WINDOW_MS) {
      this.completeRate.set(pluginId, { windowStart: now, count: 1 });
      return false;
    }
    current.count += 1;
    return current.count > MAX_COMPLETES_PER_WINDOW;
  }

  /**
   * `session.getActive`: the selected session as the shell shows it.
   *
   * Ungated like `workspace.get`, because it reports facts the user already
   * sees — the session on screen and its project path — and never a session the
   * plugin names. Turn identity comes from the host's live turn map, so a plugin
   * does not have to infer a running task from the previous turn's end event.
   */
  private async readActiveSession(loaded: LoadedPlugin): Promise<PluginActiveSession | null> {
    if (!this.services.getActiveSession) {
      throw apiError("UNSUPPORTED", "host api not available: session.getActive");
    }
    // A project-scoped plugin is not part of another project's conversation, so
    // it does not get to read which session that project has open.
    if (!this.services.isPluginActiveInProject?.(loaded.manifest.id)) {
      throw apiError("PERMISSION_DENIED", "plugin is not active in this project");
    }
    const snapshot = this.services.getActiveSession();
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "session.getActive",
      ok: true,
      ts: Date.now(),
    });
    return snapshot;
  }

  /**
   * `ui.revealView`: open one of the plugin's own views in a session's work
   * panel.
   *
   * The plugin names a view and a subject; the host decides where the view
   * appears. Every refusal here replaces a guess: `ui.view` must be held, a
   * `viewId` must resolve to exactly one declared view, a subject must stay
   * bounded, and a named session must still be the one the user is looking at.
   * A work-panel tab belongs to a session, so a stale request would open a
   * panel nobody is watching — refusing it is the whole point of the call.
   */
  private async revealWorkPanelView(
    loaded: LoadedPlugin,
    input?: PluginRevealViewInput,
  ): Promise<void> {
    this.assertPermission(loaded, "ui.view");
    const views = loaded.manifest.contributes?.views ?? [];
    if (views.length === 0) {
      throw apiError("NOT_FOUND", "plugin does not declare a work panel view");
    }
    if (!this.services.isPluginActiveInProject?.(loaded.manifest.id)) {
      throw apiError("PERMISSION_DENIED", "plugin is not active in this project");
    }
    const requested = typeof input?.viewId === "string" ? input.viewId.trim() : "";
    const view = requested
      ? views.find((candidate) => candidate?.id === requested)
      : views.length === 1
        ? views[0]
        : undefined;
    if (!view) {
      throw apiError(
        requested ? "NOT_FOUND" : "INVALID_ARGUMENT",
        requested
          ? `plugin has no view: ${requested}`
          : "viewId is required when the plugin declares more than one view",
      );
    }
    const location = typeof input?.location === "string" ? input.location.trim() : "";
    if (location.length > MAX_VIEW_LOCATION_CHARS) {
      throw apiError(
        "INVALID_ARGUMENT",
        `location must be at most ${MAX_VIEW_LOCATION_CHARS} characters`,
      );
    }
    const named = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    const active = this.services.getActiveSession?.() ?? null;
    const sessionId = named || active?.sessionId || "";
    if (!sessionId) {
      throw apiError("INVALID_ARGUMENT", "no session is active");
    }
    if (named && active?.sessionId !== named) {
      throw apiError("INVALID_ARGUMENT", "the session is no longer the active one");
    }
    if (!this.services.revealView) {
      throw apiError("UNSUPPORTED", "host api not available: ui.revealView");
    }
    await this.services.revealView({
      pluginId: loaded.manifest.id,
      viewId: view.id,
      sessionId,
      location: location || null,
    });
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "ui.revealView",
      ok: true,
      ts: Date.now(),
    });
  }
  /**
   * `pi.composer.suggest`: one line into the composer of the session the user
   * is looking at (`composer.suggest`, ADR 0333).
   *
   * The plugin names the session and the turn its text answers. Nothing here
   * can fail the plugin for a place that will not show it: the text is shaped
   * rather than refused, and "not shown" comes back as a reason the plugin can
   * log. What does throw is a broken call — no session id, no text left after
   * shaping, a lifetime that is not a number — like every other host API.
   */
  private async suggestComposer(
    loaded: LoadedPlugin,
    input?: PluginComposerSuggestInput,
  ): Promise<PluginComposerSuggestResult> {
    this.assertPermission(loaded, "composer.suggest");
    const raw = input && typeof input === "object" ? input : ({} as PluginComposerSuggestInput);
    const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
    if (!sessionId || sessionId.length > MAX_SESSION_ID_CHARS) {
      throw apiError("INVALID_PARAMS", "sessionId must be a non-empty string");
    }
    const turnId = typeof raw.turnId === "string" ? raw.turnId.trim() : "";
    if (turnId.length > MAX_SESSION_ID_CHARS) {
      throw apiError("INVALID_PARAMS", "turnId must be at most 128 characters");
    }
    const text = composerSuggestionText(raw.text);
    if (!text) throw apiError("INVALID_PARAMS", "text must contain at least one visible character");
    const ttlMs = composerSuggestionTtl(raw.ttlMs);
    // A plugin scoped to another project is not part of this conversation, so
    // it does not get to write into the composer the user is looking at.
    if (!this.services.isPluginActiveInProject?.(loaded.manifest.id)) {
      return { shown: false, reason: "session-not-visible" };
    }
    if (!this.services.suggestComposer) {
      throw apiError("UNSUPPORTED", "host api not available: composer.suggest");
    }
    const result = await this.services.suggestComposer({
      pluginId: loaded.manifest.id,
      sessionId,
      ...(turnId ? { turnId } : {}),
      text,
      ttlMs,
    });
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "composer.suggest",
      ok: true,
      sessionId,
      shown: result.shown,
      ...(result.shown ? {} : { reason: result.reason }),
      ts: Date.now(),
    });
    return result;
  }

  /**
   * `pi.composer.clearSuggestion`: drop the caller's own line. Nothing is shown
   * when it is already gone, so the answer never depends on what the shell had.
   */
  private clearComposerSuggestion(
    loaded: LoadedPlugin,
    input?: PluginComposerClearSuggestionInput,
  ): { ok: true } {
    this.assertPermission(loaded, "composer.suggest");
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    if (sessionId.length > MAX_SESSION_ID_CHARS) {
      throw apiError("INVALID_PARAMS", "sessionId must be at most 128 characters");
    }
    this.services.clearComposerSuggestion?.(loaded.manifest.id, sessionId || undefined);
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "composer.clearSuggestion",
      ok: true,
      sessionId: sessionId || null,
      ts: Date.now(),
    });
    return { ok: true };
  }


  private async readSessionContext(loaded: LoadedPlugin): Promise<PluginLlmContext> {
    this.assertPermission(loaded, "session.read");
    const inFlight = this.inFlightTool(loaded.manifest.id);
    const sessionId = inFlight?.sessionId?.trim() ?? "";
    if (!sessionId) {
      throw apiError("INVALID_ARGUMENT", "session context is only available during tool execution");
    }
    if (!this.services.getSessionContext) {
      throw apiError("UNSUPPORTED", "host api not available: session.getLlmContext");
    }
    const stripToolName = inFlight?.toolName
      ? pluginToolName(loaded.manifest.id, inFlight.toolName)
      : undefined;
    const context = await this.services.getSessionContext(sessionId, stripToolName);
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "session.getLlmContext",
      ok: true,
      sessionId,
      count: context.messages.length,
      truncated: context.truncated,
      ts: Date.now(),
    });
    return context;
  }

  private async runAgentComplete(
    loaded: LoadedPlugin,
    input: PluginCompleteInput,
  ): Promise<PluginCompleteResult> {
    this.assertPermission(loaded, "agent.complete");
    const modelKey = String(input.modelKey ?? "").trim();
    if (!modelKey || !modelKey.includes("/")) {
      throw apiError("INVALID_ARGUMENT", "modelKey must be providerId/modelId");
    }
    const system = typeof input.system === "string" ? input.system : "";
    if (system.length > MAX_COMPLETE_SYSTEM_CHARS) {
      throw apiError("INVALID_ARGUMENT", "system prompt exceeds 32 KiB");
    }
    const messages = Array.isArray(input.messages) ? input.messages : [];
    const messageChars = messages.reduce(
      (sum, message) => sum + String(message?.content ?? "").length,
      0,
    );
    if (messageChars > MAX_COMPLETE_MESSAGE_CHARS) {
      throw apiError("INVALID_ARGUMENT", "messages exceed 200k characters");
    }
    if (this.completeRateExceeded(loaded.manifest.id)) {
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api: "agent.complete",
        ok: false,
        errorCode: "RATE_LIMITED",
        ts: Date.now(),
      });
      throw apiError("RATE_LIMITED", "plugin completion rate exceeded");
    }
    const includeSessionContext = input.includeSessionContext === true;
    if (includeSessionContext) {
      this.assertPermission(loaded, "session.read");
    }
    const inFlight = this.inFlightTool(loaded.manifest.id);
    if (includeSessionContext && !inFlight?.sessionId) {
      throw apiError("INVALID_ARGUMENT", "session context is only available during tool execution");
    }
    if (!this.services.complete) {
      throw apiError("UNSUPPORTED", "host api not available: agent.complete");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PLUGIN_COMPLETE_TIMEOUT_MS);
    let result: PluginCompleteResult;
    try {
      result = await this.services.complete({
        modelKey,
        thinkingLevel: input.thinkingLevel,
        system: system || undefined,
        messages,
        includeSessionContext,
        sessionId: inFlight?.sessionId,
        stripToolName: inFlight?.toolName
          ? pluginToolName(loaded.manifest.id, inFlight.toolName)
          : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        this.services.audit?.({
          pluginId: loaded.manifest.id,
          api: "agent.complete",
          ok: false,
          errorCode: "TIMEOUT",
          ts: Date.now(),
        });
        throw apiError("TIMEOUT", "plugin completion timed out");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "agent.complete",
      ok: true,
      modelKey: result.modelKey,
      systemChars: system.length,
      messageChars,
      outputChars: result.text.length,
      usage: result.usage,
      ts: Date.now(),
    });
    return result;
  }

  /**
   * Per-plugin data directory. Host-owned; the fs API cannot reach it.
   *
   * Electron main publishes the resolved data directory to
   * `PI_DESKTOP_DATA_DIR` at boot, so this reads the installation's own root
   * and a development host never writes plugin data into the packaged
   * profile's tree (D236).
   */
  private pluginDataDir(pluginId: string): string {
    const root = desktopDataDir();
    return join(root, "plugins", "data", pluginId.replace(/[^a-zA-Z0-9._-]/g, "_"));
  }

  private browserSessionId(pluginId?: string): string | undefined {
    const invocation = pluginId ? this.inFlightTool(pluginId) : undefined;
    if (!invocation) return undefined;
    const sessionId = invocation.sessionId.trim();
    if (!sessionId) throw apiError("INVALID_ARGUMENT", "Browser tool calls require a session.");
    return sessionId;
  }

  private async invokeBrowser(
    loaded: LoadedPlugin,
    method: string,
    payload?: Record<string, unknown>,
  ): Promise<unknown> {
    this.assertPermission(loaded, "browser.cdp");
    const context = loaded.manifest.id === "pi.browser" && typeof payload?.sessionId === "string" && typeof payload?.tabId === "string"
      ? { sessionId: payload.sessionId, tabId: payload.tabId } : undefined;
    const api = this.hostApi(loaded, context).browser;
    switch (method) {
      case "navigate":
        return api.navigate({
          url: payload?.url != null ? String(payload.url) : undefined,
          path: payload?.path != null ? String(payload.path) : undefined,
        });
      case "action": {
        const action = String(payload?.action ?? "");
        if (
          action === "back" ||
          action === "forward" ||
          action === "reload" ||
          action === "stop"
        ) {
          api.action(action);
        }
        return { ok: true };
      }
      case "setBounds":
        return api.setBounds(payload);
      case "setVisible":
        api.setVisible(payload?.visible === true);
        return { ok: true };
      case "getState":
        return api.getState();
      case "openExternal":
        api.openExternal();
        return { ok: true };
      case "snapshot":
        return api.snapshot();
      case "screenshot":
        return api.screenshot({ fullPage: payload?.fullPage === true });
      case "click":
        await api.click(String(payload?.uid ?? ""));
        return { ok: true };
      case "fill":
        await api.fill(String(payload?.uid ?? ""), String(payload?.text ?? ""));
        return { ok: true };
      case "evaluate":
        return api.evaluate(String(payload?.expression ?? ""));
      case "console":
        return api.console(
          typeof payload?.limit === "number" ? payload.limit : undefined,
        );
      case "cdp":
        return api.cdp(String(payload?.method ?? ""), payload?.params);
      default:
        throw apiError("UNSUPPORTED", `host api not available: browser.${method}`);
    }
  }

  private assertPermission(loaded: LoadedPlugin, perm: string): void {
    this.toolInvocations.current(loaded);
    if (!loaded.permissions.has(perm)) {
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api: perm,
        ok: false,
        errorCode: "PERMISSION_DENIED",
        ts: Date.now(),
      });
      throw apiError("PERMISSION_DENIED", `missing permission: ${perm}`);
    }
  }

  /**
   * Resolve and audit the session-data scope for one call (ADR 0351).
   *
   * `*.all` is a separate grant from `*.own`, never a widening of it, and it
   * wins when a manifest declares both. The audit line records the scope that
   * actually authorised the call, which is what lets an operator tell an
   * imported-session read from a read of the user's own conversation.
   */
  private assertSessionScope(
    loaded: LoadedPlugin,
    verb: SessionAccessVerb,
    api: string,
  ): SessionAccessScope {
    this.toolInvocations.current(loaded);
    const scope = resolveSessionScope(loaded.permissions, verb);
    if (!scope) {
      const own = `session.${verb}.own`;
      const all = `session.${verb}.all`;
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api,
        ok: false,
        errorCode: "PERMISSION_DENIED",
        required: `${own}|${all}`,
        ts: Date.now(),
      });
      throw apiError("PERMISSION_DENIED", `missing permission: ${own} or ${all}`);
    }
    this.auditSessionCall(loaded, api, scope);
    return scope;
  }

  /**
   * Message-level writes have no `.own` form, so the grant is named exactly.
   * `key` picks the grant from the one policy table in `plugin-session-access`.
   */
  private assertSessionWriteScope(
    loaded: LoadedPlugin,
    key: SessionWriteApi,
    api: string,
  ): SessionAccessScope {
    this.assertPermission(loaded, SESSION_WRITE_GRANTS[key]);
    this.auditSessionCall(loaded, api, "all");
    return "all";
  }

  private auditSessionCall(
    loaded: LoadedPlugin,
    api: string,
    scope: "own" | "all",
  ): void {
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api,
      ok: true,
      scope,
      ts: Date.now(),
    });
  }

  private assertHasOAuthProvider(loaded: LoadedPlugin): void {
    const providers = (loaded.manifest.contributes?.providers ?? []) as PluginProviderContrib[];
    if (!providers.some((provider) => provider.authKind === "oauth")) {
      throw apiError("PERMISSION_DENIED", "provider OAuth requires a declared OAuth provider");
    }
  }

  private sessionSource(
    loaded: LoadedPlugin,
    rawSource: unknown,
  ): { id: string; label?: string } {
    const source = typeof rawSource === "string" ? rawSource.trim() : "";
    const entry = (loaded.manifest.contributes?.sessionSources ?? []).find(
      (candidate) => candidate.id === source,
    );
    if (!entry) {
      throw apiError("PERMISSION_DENIED", "session source is not declared by the manifest");
    }
    return {
      id: entry.id,
      label: resolvePluginLocalizedString(entry.label, this.services.getLocale?.(), entry.id),
    };
  }

  /**
   * Turn a real panel drop into a one-file, read-only grant. The panel host
   * proves the gesture; this method still re-resolves and rechecks the path so
   * a symlink or a protected file cannot turn that gesture into broader reach.
   */
  private registerDroppedFile(
    loaded: LoadedPlugin,
    requestPath: string,
    droppedPath?: string,
  ): { grantId: string } {
    this.assertPermission(loaded, "fs.read");
    if (!droppedPath || !isAbsolute(requestPath) || resolve(requestPath) !== resolve(droppedPath)) {
      this.auditFs(loaded, "read", requestPath, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", "file was not dropped into this plugin panel");
    }
    let full: string;
    try {
      full = realpathSync(requestPath);
      if (!statSync(full).isFile()) throw new Error("not a file");
    } catch {
      this.auditFs(loaded, "read", requestPath, "NOT_FOUND");
      throw apiError("NOT_FOUND", `cannot register dropped file: ${requestPath}`);
    }
    if (this.isProtectedPath(full) || isDeniedFsPath(normalizeFsPath(full))) {
      this.auditFs(loaded, "read", requestPath, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", "dropped path is reserved by the app");
    }
    const grantId = randomUUID();
    loaded.dropGrants.set(grantId, { fullPath: full, requestPath: resolve(requestPath) });
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "fs.registerDropped",
      ok: true,
      ts: Date.now(),
      path: `<dropped>/${basename(full)}`,
    });
    return { grantId };
  }

  /**
   * The directory one fs call resolves against.
   *
   * A `userSelected` mode keeps the directory the user picked. Every other mode
   * resolves the project of the session that invoked the tool: two sessions can
   * sit on two projects at once, so the visible workspace is a fallback only --
   * for a panel call, which has no tool session, and for a session the host has
   * not launched yet.
   */
  private fsRoot(loaded: LoadedPlugin, rule: PluginFsRule): string | null {
    if (rule.root === "userSelected") return loaded.userRoot ?? null;
    const sessionId = this.inFlightTool(loaded.manifest.id)?.sessionId.trim() || undefined;
    return pluginWorkspacePath(this.services, sessionId);
  }

  private remoteFsRead(loaded: LoadedPlugin, operation: "list" | "preview", ref: string, options?: PluginFsReadOptions) {
    this.assertPermission(loaded, "fs.read");
    const rule = loaded.fsPolicy.read ?? { root: "workspace", scope: [] };
    return readRemotePluginFiles({
      workspacePath: this.fsRoot(loaded, rule), currentWorkspacePath: () => this.fsRoot(loaded, rule),
      isActive: () => this.loaded.get(loaded.manifest.id) === loaded,
      scope: rule.scope, read: this.services.readRemoteWorkspaceFiles,
      audit: (entry) => this.services.audit?.({ ...entry, pluginId: loaded.manifest.id }),
    }, operation, ref, options);
  }

  private assertFileWorkspace(loaded: LoadedPlugin, options?: PluginFsReadOptions): void {
    if (!options) return;
    if (this.loaded.get(loaded.manifest.id) !== loaded) throw apiError("PLUGIN_UNLOADED", "The plugin was unloaded during the file request");
    const rule = loaded.fsPolicy.read ?? { root: "workspace", scope: [] };
    if (this.fsRoot(loaded, rule) !== options.workspacePath) throw apiError("WORKSPACE_CHANGED", "The file view's workspace has changed");
  }

  private captureFileWorkspace(loaded: LoadedPlugin, options?: PluginFsReadOptions): PluginFsReadOptions {
    this.assertPermission(loaded, "fs.read");
    this.assertFileWorkspace(loaded, options);
    const rule = loaded.fsPolicy.read ?? { root: "workspace", scope: [] };
    const workspacePath = this.fsRoot(loaded, rule);
    if (!workspacePath) throw apiError("NOT_FOUND", "No workspace is open");
    return { workspacePath };
  }

  /**
   * Resolve one file request and decide whether it may proceed.
   *
   * Four gates in a fixed order, because each one is only sound behind the
   * previous: the permission says the plugin may touch files at all;
   * containment says the path is really inside its root (through links, not
   * just lexically); the deny-list refuses credentials under every grant; and
   * only then does the declared scope -- or the user -- decide.
   */
  private async resolveFsRequest(
    loaded: LoadedPlugin,
    mode: PluginFsMode,
    requestPath: string,
    options: { create?: boolean; dropGrantId?: string } = {},
  ): Promise<{ full: string; rel: string; root: string }> {
    this.assertPermission(loaded, `fs.${mode}`);
    if (typeof options.dropGrantId === "string") {
      if (mode !== "read") {
        throw apiError("PERMISSION_DENIED", "dropped-file grants are read-only");
      }
      const grant = loaded.dropGrants.get(options.dropGrantId);
      if (!grant) {
        this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
        throw apiError("PERMISSION_DENIED", "dropped-file grant is missing or expired");
      }
      if (!isAbsolute(requestPath) || resolve(requestPath) !== grant.requestPath) {
        this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
        throw apiError("PERMISSION_DENIED", "path does not match the dropped-file grant");
      }
      let full = grant.fullPath;
      try {
        full = realpathSync(full);
      } catch {
        this.auditFs(loaded, mode, requestPath, "NOT_FOUND");
        throw apiError("NOT_FOUND", `path not found: ${requestPath}`);
      }
      let requestedFull: string;
      try {
        requestedFull = realpathSync(requestPath);
      } catch {
        this.auditFs(loaded, mode, requestPath, "NOT_FOUND");
        throw apiError("NOT_FOUND", `path not found: ${requestPath}`);
      }
      if (full !== grant.fullPath || requestedFull !== grant.fullPath || !statSync(full).isFile()) {
        this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
        throw apiError("PERMISSION_DENIED", "dropped file was replaced");
      }
      if (this.isProtectedPath(full) || isDeniedFsPath(normalizeFsPath(full))) {
        this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
        throw apiError("PERMISSION_DENIED", "dropped path is reserved by the app");
      }
      return { full, rel: `<dropped>/${basename(full)}`, root: dirname(full) };
    }
    const rule: PluginFsRule = loaded.fsPolicy[mode] ?? { root: "workspace", scope: [] };
    const root = this.fsRoot(loaded, rule);
    assertLocalPluginRoot(root);
    if (!root) {
      throw apiError(
        "NOT_FOUND",
        rule.root === "userSelected"
          ? "no directory has been chosen; call fs.requestDirectory first"
          : "No workspace is open",
      );
    }

    const full = options.create
      ? await resolveRealPathForCreateWithinRoot(root, requestPath)
      : await resolveRealPathWithinRoot(root, requestPath);
    if (!full) {
      // A path that simply is not there gets said so. Only a path that exists
      // and resolves outside the root is an escape, and telling a plugin author
      // with a typo that they tried to escape the workspace is a lie that costs
      // them an afternoon.
      const lexical = !options.create && resolveWithinRoot(root, requestPath);
      const missing = isAbsolute(requestPath)
        ? !existsSync(requestPath)
        : lexical
          ? !existsSync(lexical)
          : false;
      const code = missing ? "NOT_FOUND" : "INVALID_ARGUMENT";
      this.auditFs(loaded, mode, requestPath, code);
      throw apiError(
        code,
        missing
          ? `path not found: ${requestPath}`
          : `path escapes the plugin's root: ${requestPath}`,
      );
    }
    // Both sides have to be resolved through links or the relative path comes
    // out as an escape whenever the root itself sits behind one, which is the
    // normal shape of a temp directory on macOS.
    const rootReal = realpathOrSelf(root);
    const rel = normalizeFsPath(relative(rootReal, full));

    if (this.isProtectedPath(full)) {
      this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", "path is reserved by the app");
    }
    if (isDeniedFsPath(rel)) {
      this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
      throw apiError(
        "PERMISSION_DENIED",
        `credentials and repository internals are never readable by plugins: ${rel}`,
      );
    }

    // A directory the user pointed at is the grant; there is nothing narrower
    // to declare, so no scope is required inside it.
    if (rule.root === "userSelected") return { full, rel, root: rootReal };
    if (isFsPathInScope(rel, rule.scope)) return { full, rel, root: rootReal };
    if (mode === "delete" && rule.own && this.ownsWrite(loaded, full)) {
      return { full, rel, root: rootReal };
    }

    await this.requestFsConsent(loaded, mode, rel, full, "scope");
    return { full, rel, root: rootReal };
  }

  /**
   * Resolve a request that names a file in another folder of the open project
   * (ADR 0249, ADR 0263, ADR 0264). A view browsing a sibling folder can only
   * address that folder's entries absolutely, and the two host-mediated actions
   * it offers for them (fs.openDefault, fs.openInBrowser, fs.reveal) are the only requests that
   * arrive that way. The widening is narrow: only for a plugin whose declared
   * root is the workspace, only for an absolute path already inside one of the
   * project's registered folder roots (resolved through links, so a symlink
   * cannot carry it out of the folder that contains it), with the declared scope
   * matched against the path relative to the folder that answered, and with the
   * same protected-path and credential guards every other request passes. No
   * file content travels back through this route: it asks the OS to show a file
   * the user right-clicked. Null means it is not such a request, and the caller
   * falls back to the ordinary rooted resolution and its refusal.
   */
  private async resolveRegisteredFolderRequest(
    loaded: LoadedPlugin,
    requestPath: string,
  ): Promise<{ full: string; rel: string; root: string } | null> {
    assertLocalPluginRoot(this.fsRoot(loaded, loaded.fsPolicy.read ?? { root: "workspace", scope: [] }));
    if (!isAbsolute(String(requestPath ?? ""))) return null;
    const rule: PluginFsRule = loaded.fsPolicy.read ?? { root: "workspace", scope: [] };
    if (rule.root !== "workspace") return null;
    const roots = (pluginWorkspaceForCall(this.services, this.inFlightTool(loaded.manifest.id)?.sessionId.trim() || undefined)?.roots ?? [])
      .map((entry) => entry?.path)
      .filter((path): path is string => Boolean(path));
    if (roots.length === 0) return null;
    this.assertPermission(loaded, "fs.read");

    const wanted = resolve(String(requestPath));
    const matches: Array<{ full: string; rel: string; root: string }> = [];
    for (const candidate of roots) {
      const base = resolve(candidate);
      const lexical = relative(base, wanted);
      if (!lexical || lexical.startsWith("..") || isAbsolute(lexical)) continue;
      const resolved = await resolveRealPathWithinRoot(base, lexical);
      if (!resolved) continue;
      const rootReal = realpathOrSelf(base);
      matches.push({
        full: resolved,
        rel: normalizeFsPath(relative(rootReal, resolved)),
        root: rootReal,
      });
    }
    if (matches.length === 0) return null;
    // Folders may be nested in one another; the innermost is the one the user is
    // actually looking at.
    const hit = matches.reduce((best, current) => (current.rel.length < best.rel.length ? current : best));
    if (this.isProtectedPath(hit.full) || isDeniedFsPath(hit.rel)) {
      this.auditFs(loaded, "read", requestPath, "PERMISSION_DENIED");
      throw apiError(
        "PERMISSION_DENIED",
        `credentials and repository internals are never readable by plugins: ${hit.rel}`,
      );
    }
    if (!isFsPathInScope(hit.rel, rule.scope)) {
      this.auditFs(loaded, "read", requestPath, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", `outside manifest.fs.read.scope: ${hit.rel}`);
    }
    return hit;
  }

  /**
   * Whether the path lies under something the host keeps for itself. Both
   * sides are resolved through links, or a barrier reached the other way
   * around simply would not match.
   */
  private isProtectedPath(full: string): boolean {
    for (const guarded of this.services.protectedPaths?.() ?? []) {
      const barrier = realpathOrSelf(guarded);
      if (full === barrier || full.startsWith(barrier + sep)) return true;
    }
    return false;
  }

  /**
   * Ask the user, and remember the answer for the containing directory when
   * they say so. Without a consent service the access is simply refused: a
   * host that cannot ask must not assume yes.
   */
  private async requestFsConsent(
    loaded: LoadedPlugin,
    mode: PluginFsMode,
    rel: string,
    full: string,
    reason: "scope" | "rate",
  ): Promise<void> {
    const pluginId = loaded.manifest.id;
    const key = `${mode}:${reason === "rate" ? "*" : dirname(full)}`;
    if (this.fsConsent.get(pluginId)?.has(key)) return;
    const ask = this.services.confirmFsAccess;
    if (!ask) {
      this.auditFs(loaded, mode, rel, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", `outside manifest.fs.${mode}.scope: ${rel}`);
    }
    const answer = await ask({
      pluginId,
      pluginName: loaded.manifest.name,
      mode,
      path: rel,
      fullPath: full,
      reason,
    });
    if (answer === "deny") {
      this.auditFs(loaded, mode, rel, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", `the user refused ${mode} on ${rel}`);
    }
    if (answer === "session") {
      const grants = this.fsConsent.get(pluginId) ?? new Set<string>();
      grants.add(key);
      this.fsConsent.set(pluginId, grants);
    }
    this.services.audit?.({
      pluginId,
      api: `fs.${mode}`,
      ok: true,
      ts: Date.now(),
      path: rel,
      data: { consent: answer, reason },
    });
  }

  private auditFs(
    loaded: LoadedPlugin,
    mode: PluginFsMode,
    path: string,
    errorCode: string,
  ): void {
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: `fs.${mode}`,
      ok: false,
      errorCode,
      ts: Date.now(),
      path,
    });
  }

  /** Absolute path of one plugin's write ledger. */
  private ledgerPath(loaded: LoadedPlugin): string {
    return join(this.pluginDataDir(loaded.manifest.id), WRITE_LEDGER_FILE);
  }

  /**
   * Paths this plugin wrote, mapped to the mtime it left behind. Kept on disk
   * so `fs.delete.own` survives a restart, and host-owned so the plugin API
   * cannot reach it. (A plugin process can still touch the file directly --
   * that is the same advisory limit every permission has until the plugin
   * runtime itself is sandboxed, and it grants nothing `node:fs` would not.)
   */
  private readLedger(loaded: LoadedPlugin): Record<string, number> {
    const cached = this.writeLedgers.get(loaded.manifest.id);
    if (cached) return cached;
    let ledger: Record<string, number> = {};
    try {
      const raw = JSON.parse(readFileSync(this.ledgerPath(loaded), "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [path, mtime] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof mtime === "number") ledger[path] = mtime;
        }
      }
    } catch {
      ledger = {};
    }
    this.writeLedgers.set(loaded.manifest.id, ledger);
    return ledger;
  }

  /** Record a write so the plugin can clean up after itself later. */
  private recordWrite(loaded: LoadedPlugin, full: string): void {
    const ledger = this.readLedger(loaded);
    let mtime = Date.now();
    try {
      mtime = statSync(full).mtimeMs;
    } catch {
      // Keep the wall clock; the ownership check tolerates a coarse value.
    }
    ledger[full] = mtime;
    const keys = Object.keys(ledger);
    if (keys.length > MAX_WRITE_LEDGER_ENTRIES) {
      for (const stale of keys.slice(0, keys.length - MAX_WRITE_LEDGER_ENTRIES)) {
        delete ledger[stale];
      }
    }
    try {
      const dir = this.pluginDataDir(loaded.manifest.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(this.ledgerPath(loaded), JSON.stringify(ledger), "utf8");
    } catch {
      // A ledger we cannot persist only costs the plugin its own-delete
      // shortcut on the next run; it never widens anything.
    }
  }

  /**
   * Whether the plugin wrote this exact file and nobody has touched it since.
   * A newer mtime means the user edited it, which makes it the user's file
   * again and sends the delete to a prompt.
   */
  private ownsWrite(loaded: LoadedPlugin, full: string): boolean {
    const recorded = this.readLedger(loaded)[full];
    if (recorded === undefined) return false;
    try {
      // One second of slack: some filesystems round mtime down.
      return statSync(full).mtimeMs <= recorded + 1000;
    } catch {
      return false;
    }
  }

  /** Rolling delete window per plugin, mirroring the bus publish brake. */
  private deleteRateExceeded(loaded: LoadedPlugin): boolean {
    const now = Date.now();
    loaded.deletes = loaded.deletes.filter((at) => now - at < DELETE_RATE_WINDOW_MS);
    loaded.deletes.push(now);
    return loaded.deletes.length > MAX_DELETES_PER_WINDOW;
  }

  /** Host-side implementation of the allowlisted APIs; shared with panel bridge. */
  /**
   * The audio surface fails closed. The permission gate runs first, so an
   * ungranted plugin gets the same `PERMISSION_DENIED` as any other API, and a
   * granted one gets an audited `UNSUPPORTED` instead of a silent success or an
   * uncoded crash. Nothing here touches a device.
   */
  private refuseAudio(loaded: LoadedPlugin, api: string): never {
    this.assertPermission(
      loaded,
      AUDIO_PLAYBACK_APIS.has(api) ? "audio.playback.background" : "audio.capture.background",
    );
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api,
      ok: false,
      errorCode: "UNSUPPORTED",
      ts: Date.now(),
    });
    throw apiError("UNSUPPORTED", `host api not available: ${api}`);
  }

  private hostApi(loaded: LoadedPlugin, browserContext?: { sessionId: string; tabId: string }) {
    return {
      ...interfaceHostApi.call(this.internals, loaded),
      ...filesHostApi.call(this.internals, loaded),
      ...systemHostApi.call(this.internals, loaded, browserContext),
    };
  }
}
