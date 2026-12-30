import { createPluginSecretsApi } from "./plugin-secrets";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pluginThemeId, sanitizeThemeCss, validatePluginThemeVariables, THEME_CSS_MAX_BYTES, resolvePluginLocalizedString, type PluginNativeNotificationInput, type PluginRevealViewInput, type PluginComposerSuggestInput, type PluginComposerClearSuggestionInput } from "@pi-desktop/plugin-sdk";
import { pluginWorkspaceForCall } from "./plugin-workspace-context";
import type { McpControlInvokeInput } from "./mcp-control";
import { THEME_LOCAL_ID_PATTERN, THEME_VARIABLES_SETTINGS_KEY, apiError, resolveInsidePlugin } from "./plugin-runtime-support";
import type { LoadedPlugin } from "./plugin-runtime-support";
import type { RuntimeInternals } from "./plugin-runtime-internal";

type Host = Pick<RuntimeInternals,
  | "assertPermission"
  | "clearComposerSuggestion"
  | "externalThemeAsset"
  | "getThemes"
  | "hostApi"
  | "inFlightTool"
  | "loaded"
  | "netDomains"
  | "pluginDataDir"
  | "revealWorkPanelView"
  | "services"
  | "suggestComposer"
  | "themeVariablesCss"
  | "themes"
>;

export function interfaceHostApi(this: Host, loaded: LoadedPlugin) {
  const pluginId = loaded.manifest.id;
  const pluginPath = loaded.path;

  const dataPath = () => {
    const dir = this.pluginDataDir(pluginId);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  return {
    secrets: createPluginSecretsApi({
      pluginId: loaded.manifest.id,
      assertPermission: () => {
        if (this.loaded.get(loaded.manifest.id) !== loaded || (loaded.disposing && !loaded.cleanupActive)) throw apiError("PERMISSION_DENIED", "Plugin is no longer active");
        this.assertPermission(loaded, "secrets.store");
      },
      callHost: (method, params) => {
        if (!this.services.secretsHostCall) throw apiError("UNSUPPORTED", "Plugin secret storage is unavailable");
        return this.services.secretsHostCall(method, params);
      },
    }),
    app: {
      getVersion: async () => this.services.getAppVersion?.() ?? "0.2.1",
      getLocale: async () => this.services.getLocale?.() ?? "en",
      getCapabilities: async () => ({
        sessionUserMessagePersisted: loaded.permissions.has("session.observe"),
        composerSuggestionCandidates: true,
      }),
      getAppearance: async () =>
        this.services.getAppearance?.() ?? {
          theme: "system",
          base: "system",
          locale: this.services.getLocale?.() ?? "en",
          pluginTheme: null,
        },
      setTheme: async (themeId: string) => {
        this.assertPermission(loaded, "ui.theme");
        const raw = String(themeId ?? "").trim();
        const isBuiltin =
          raw === "system" || raw === "light" || raw === "dark";
        if (!isBuiltin && !this.themes.has(raw)) {
          throw apiError("INVALID_ARGUMENT", `unknown theme id: ${raw || "(empty)"}`);
        }
        if (!this.services.setThemePreference) {
          throw apiError("UNSUPPORTED", "host api not available: app.setTheme");
        }
        await this.services.setThemePreference(raw);
        this.services.audit?.({
          pluginId,
          api: "app.setTheme",
          ok: true,
          theme: raw,
          ts: Date.now(),
        });
      },
    },
    themes: {
      upsert: async (input: {
        id: string;
        label: string;
        base: "light" | "dark";
        css: string;
      }) => {
        this.assertPermission(loaded, "ui.theme");
        const themeId = String(input?.id ?? "").trim();
        if (!THEME_LOCAL_ID_PATTERN.test(themeId)) {
          throw apiError(
            "INVALID_ARGUMENT",
            `theme id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}: ${themeId}`,
          );
        }
        const base = input?.base === "light" ? "light" : "dark";
        const label = String(input?.label ?? "").trim() || themeId;
        const rawCss = String(input?.css ?? "");
        const sanitized = sanitizeThemeCss(rawCss, THEME_CSS_MAX_BYTES, (target) =>
          this.externalThemeAsset(loaded, target),
        );
        if (!sanitized.ok) {
          throw apiError("INVALID_ARGUMENT", sanitized.error);
        }
        const id = pluginThemeId(pluginId, themeId);
        const previous = this.themes.get(id);
        this.themes.set(id, {
          id,
          pluginId,
          themeId,
          label,
          base,
          css: sanitized.css,
          ...(previous?.windowBackground ? { windowBackground: previous.windowBackground } : {}),
          ...(previous?.windowCornerRadius !== undefined
            ? { windowCornerRadius: previous.windowCornerRadius }
            : {}),
        });
        this.services.onPluginThemesChanged?.(pluginId);
        this.services.audit?.({
          pluginId,
          api: "themes.upsert",
          ok: true,
          themeId,
          ts: Date.now(),
        });
      },
      remove: async (themeId: string) => {
        this.assertPermission(loaded, "ui.theme");
        const local = String(themeId ?? "").trim();
        const id = local.startsWith("plugin:") ? local : pluginThemeId(pluginId, local);
        const existing = this.themes.get(id);
        if (!existing || existing.pluginId !== pluginId) {
          throw apiError("NOT_FOUND", `theme not found: ${local}`);
        }
        this.themes.delete(id);
        this.services.onPluginThemesChanged?.(pluginId);
        this.services.audit?.({
          pluginId,
          api: "themes.remove",
          ok: true,
          themeId: existing.themeId,
          ts: Date.now(),
        });
      },
      list: async () => {
        this.assertPermission(loaded, "ui.theme");
        return this.getThemes()
          .filter((theme) => theme.pluginId === pluginId)
          .map((theme) => ({
            id: theme.id,
            themeId: theme.themeId,
            label: theme.label,
            base: theme.base,
          }));
      },
      setVariables: async (themeId: string, values: Record<string, number | string>) => {
        this.assertPermission(loaded, "ui.theme");
        const localThemeId = String(themeId ?? "").replace(`plugin:${pluginId}:`, "");
        const contribution = (loaded.manifest.contributes?.themes ?? []).find(
          (theme) => theme.id === localThemeId,
        );
        if (!contribution) throw apiError("NOT_FOUND", `theme not found: ${themeId}`);
        const declarations = contribution.variables ?? [];
        if (!declarations.length) throw apiError("INVALID_ARGUMENT", "theme declares no runtime variables");
        let patch: Record<string, number | string>;
        try {
          patch = validatePluginThemeVariables(declarations, values);
        } catch (error) {
          throw apiError("INVALID_ARGUMENT", error instanceof Error ? error.message : "invalid theme variables");
        }
        const id = pluginThemeId(pluginId, localThemeId);
        // Read the raw private record here. `plugin.getSettings()` intentionally
        // removes host-reserved state before exposing it to plugin code.
        const settingsFile = join(this.pluginDataDir(pluginId), "settings.json");
        let current: Record<string, unknown> = {};
        try {
          if (existsSync(settingsFile)) current = JSON.parse(readFileSync(settingsFile, "utf8"));
        } catch {
          current = {};
        }
        const existing = current[THEME_VARIABLES_SETTINGS_KEY];
        const stored = existing && typeof existing === "object" && !Array.isArray(existing) ? existing as Record<string, unknown> : {};
        const previous = stored[id] && typeof stored[id] === "object" && !Array.isArray(stored[id]) ? stored[id] as Record<string, unknown> : {};
        const next = {
          ...current,
          [THEME_VARIABLES_SETTINGS_KEY]: { ...stored, [id]: { ...previous, ...patch } },
        };
        const dir = this.pluginDataDir(pluginId);
        mkdirSync(dir, { recursive: true });
        writeFileSync(settingsFile, JSON.stringify(next, null, 2), "utf8");
        const registered = this.themes.get(id);
        if (registered) {
          registered.variablesCss = this.themeVariablesCss(loaded, id, declarations);
          this.services.onPluginThemesChanged?.(pluginId);
        }
        this.services.audit?.({ pluginId, api: "themes.setVariables", ok: true, themeId: localThemeId, ts: Date.now() });
      },
    },
    plugin: {
      getId: () => pluginId,
      getManifest: () => loaded.manifest,
      getSettings: async () => {
        const defaults: Record<string, unknown> = {};
        for (const s of loaded.manifest.contributes?.settings ?? []) {
          defaults[s.key] = s.default;
        }
        const file = join(dataPath(), "settings.json");
        if (!existsSync(file)) return defaults;
        try {
          const stored = JSON.parse(readFileSync(file, "utf8"));
          if (stored && typeof stored === "object") delete stored[THEME_VARIABLES_SETTINGS_KEY];
          return { ...defaults, ...stored };
        } catch {
          return defaults;
        }
      },
      setSettings: async (partial: Record<string, unknown>) => {
        const current = await this.hostApi(loaded).plugin.getSettings();
        const next = { ...current, ...partial };
        writeFileSync(join(dataPath(), "settings.json"), JSON.stringify(next, null, 2), "utf8");
      },
      getDataPath: async () => dataPath(),
    },
    ui: {
      openPanel: async (options?: { title?: string }) => {
        this.assertPermission(loaded, "ui.panel");
        const panel = loaded.manifest.ui?.panel;
        if (!panel) throw apiError("NOT_FOUND", "plugin does not declare ui.panel");
        const htmlPath = resolveInsidePlugin(pluginPath, panel);
        if (!htmlPath) {
          throw apiError("INVALID_PARAMS", `panel html must stay inside the plugin: ${panel}`);
        }
        if (!existsSync(htmlPath)) {
          throw apiError("NOT_FOUND", `panel html missing: ${panel}`);
        }
        await this.services.openPanel({
          pluginId,
          title:
            options?.title ||
            resolvePluginLocalizedString(
              loaded.manifest.ui?.title,
              this.services.getLocale?.(),
              loaded.manifest.name,
            ),
          shape: loaded.manifest.ui?.shape,
          alwaysOnTop: loaded.manifest.ui?.alwaysOnTop,
          resizable: loaded.manifest.ui?.resizable,
          width: loaded.manifest.ui?.width ?? 480,
          height: loaded.manifest.ui?.height ?? 360,
          htmlPath,
          netDomains: this.netDomains(loaded),
          netAnyHost: loaded.permissions.has("net.anyHost"),
          allowMicrophone: loaded.permissions.has("ui.microphone"),
          ...(loaded.development ? { development: true } : {}),
        });
        this.services.audit?.({
          pluginId,
          api: "ui.openPanel",
          ok: true,
          ts: Date.now(),
        });
      },
      closePanel: async () => {
        await this.services.closePanel(pluginId);
      },
      showToast: async (message: string, level?: "info" | "warn" | "error") => {
        this.services.showToast(message, level);
      },
      notify: async (input: { title: string; body?: string }) => {
        this.assertPermission(loaded, "notify");
        this.services.notify(input);
      },
      getNotificationPermission: async () => {
        this.assertPermission(loaded, "notify");
        return this.services.getNotificationPermission();
      },
      requestNotificationPermission: async () => {
        this.assertPermission(loaded, "notify");
        return this.services.requestNotificationPermission();
      },
      showNativeNotification: async (input: PluginNativeNotificationInput) => {
        this.assertPermission(loaded, "notify");
        return this.services.showNativeNotification(input);
      },
      /** Show one of this plugin's own views in a session's work panel. */
      revealView: async (input?: PluginRevealViewInput) =>
        this.revealWorkPanelView(loaded, input),
    },
    composer: {
      /**
       * One dismissible line in the placeholder layer of the composer the
       * user is looking at (`composer.suggest`, ADR 0333).
       */
      suggest: async (input?: PluginComposerSuggestInput) =>
        this.suggestComposer(loaded, input),
      getSuggestionTarget: async (input: unknown) => {
        this.assertPermission(loaded, "composer.suggest");
        if (!this.services.getComposerSuggestionTarget) throw apiError("UNSUPPORTED", "host api not available: composer.getSuggestionTarget");
        return this.services.getComposerSuggestionTarget(pluginId, input);
      },
      suggestCandidates: async (input: unknown) => {
        this.assertPermission(loaded, "composer.suggest");
        if (!this.services.suggestComposerCandidates) throw apiError("UNSUPPORTED", "host api not available: composer.suggestCandidates");
        return this.services.suggestComposerCandidates(pluginId, input);
      },
      clearSuggestion: async (input?: PluginComposerClearSuggestionInput) =>
        this.clearComposerSuggestion(loaded, input),
    },
    workspace: {
      get: async () => {
        return pluginWorkspaceForCall(this.services, this.inFlightTool(pluginId)?.sessionId.trim() || undefined);
      },
    },
    projects: {
      list: async () => this.services.listProjects?.() ?? [],
    },
    desktop: {
      subscribeAgentEvents: async (input: unknown) => {
        this.assertPermission(loaded, "desktop.control");
        if (loaded.disposing || this.loaded.get(pluginId) !== loaded) {
          throw apiError("PLUGIN_UNLOADED", "Plugin is not available");
        }
        const sessionId = input && typeof input === "object" && !Array.isArray(input)
          ? (input as { sessionId?: unknown }).sessionId : undefined;
        if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 128) {
          throw apiError("INVALID_PARAMS", "A bounded sessionId is required");
        }
        for (const [subscriptionId, existing] of loaded.agentSubscriptions) {
          if (existing === sessionId.trim()) return { subscriptionId };
        }
        if (loaded.agentSubscriptions.size >= 64) {
          throw apiError("BUSY", "Agent event subscription limit reached");
        }
        const subscriptionId = randomUUID();
        loaded.agentSubscriptions.set(subscriptionId, sessionId.trim());
        return { subscriptionId };
      },
      unsubscribeAgentEvents: async (input: unknown) => {
        this.assertPermission(loaded, "desktop.control");
        const subscriptionId = input && typeof input === "object" && !Array.isArray(input)
          ? (input as { subscriptionId?: unknown }).subscriptionId : undefined;
        if (typeof subscriptionId !== "string" || !subscriptionId) {
          throw apiError("INVALID_PARAMS", "subscriptionId is required");
        }
        loaded.agentSubscriptions.delete(subscriptionId);
      },
      listOperations: async () => {
        this.assertPermission(loaded, "desktop.control");
        const controller = this.services.desktopControl;
        if (!controller) {
          throw apiError("UNSUPPORTED", "host api not available: desktop.listOperations");
        }
        const operations = controller.operations;
        this.services.audit?.({
          pluginId,
          api: "desktop.listOperations",
          ok: true,
          count: operations.length,
          ts: Date.now(),
        });
        return operations.map(({ id, description, risk }) => ({ id, description, risk }));
      },
      invoke: async (rawInput: unknown) => {
        this.assertPermission(loaded, "desktop.control");
        if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
          throw apiError("INVALID_PARAMS", "desktop.invoke input must be an object");
        }
        const input = rawInput as Record<string, unknown>;
        const operation = typeof input.operation === "string" ? input.operation : "";
        if (loaded.disposing && !["agent/abort", "session/get", "session/delete"].includes(operation)) {
          throw apiError("PLUGIN_UNLOADED", "Only execution cleanup is available while unloading");
        }
        const args = input.args === undefined ? [] : input.args;
        if (!Array.isArray(args)) {
          throw apiError("INVALID_PARAMS", "desktop.invoke args must be an array");
        }
        if (!this.services.desktopControl) {
          throw apiError("UNSUPPORTED", "host api not available: desktop.invoke");
        }
        if (operation === "session/create") {
          const createInput = args[0];
          const inheritedParent =
            createInput && typeof createInput === "object" && !Array.isArray(createInput)
              ? (createInput as Record<string, unknown>).inheritPermissionFromSessionId
              : undefined;
          if (inheritedParent !== undefined && inheritedParent !== null) {
            const callerSessionId = this.inFlightTool(pluginId)?.sessionId?.trim();
            if (
              typeof inheritedParent !== "string" ||
              !callerSessionId ||
              inheritedParent.trim() !== callerSessionId
            ) {
              throw apiError(
                "PERMISSION_DENIED",
                "permission inheritance must name the current parent session",
              );
            }
          }
        }
        const operationInfo = this.services.desktopControl.operations.find(
          (candidate) => candidate.id === operation,
        );
        // The controller's `confirm` flag is an acknowledgement by the
        // caller, not a decision by the user. A plugin can set it at will,
        // so a dangerous operation additionally needs the host's native
        // consent; a host without that service refuses outright.
        if (operationInfo?.risk === "dangerous") {
          if (input.confirm !== true) {
            throw apiError(
              "CONFIRMATION_REQUIRED",
              `confirm=true is required for ${operation}`,
            );
          }
          const consent = this.services.confirmDesktopControl;
          const granted = consent
            ? await consent({
                pluginId,
                pluginName: resolvePluginLocalizedString(
                  loaded.manifest.name,
                  this.services.getLocale?.(),
                  pluginId,
                ),
                operation,
                description: operationInfo.description,
                args,
              })
            : false;
          if (!granted) {
            this.services.audit?.({
              pluginId,
              api: "desktop.invoke",
              operation,
              risk: operationInfo.risk,
              ok: false,
              errorCode: "PERMISSION_DENIED",
              ts: Date.now(),
            });
            throw apiError(
              "PERMISSION_DENIED",
              consent
                ? `user declined ${operation}`
                : `${operation} needs a user confirmation this host cannot show`,
            );
          }
        }
        try {
          const invocation = this.inFlightTool(pluginId);
          const result = await this.services.desktopControl.invoke({
            operation,
            args,
            confirm: input.confirm === true,
            source: "plugin",
            pluginContext: {
              pluginId,
              ...(invocation?.sessionId ? { sessionId: invocation.sessionId } : {}),
              ...(invocation?.turnId ? { turnId: invocation.turnId } : {}),
              ...(invocation ? { invocationId: invocation.id } : {}),
            },
            ...(invocation ? { signal: invocation.signal } : {}),
          } satisfies McpControlInvokeInput);
          this.services.audit?.({
            pluginId,
            api: "desktop.invoke",
            operation,
            risk: operationInfo?.risk,
            ok: true,
            ts: Date.now(),
          });
          return result;
        } catch (error) {
          this.services.audit?.({
            pluginId,
            api: "desktop.invoke",
            operation,
            risk: operationInfo?.risk,
            ok: false,
            errorCode: (error as { code?: unknown })?.code,
            ts: Date.now(),
          });
          throw error;
        }
      },
    },
  };
}
