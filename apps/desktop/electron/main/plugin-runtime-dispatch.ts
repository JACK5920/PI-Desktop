import { pluginToolName, type PluginCompleteInput, type PluginProviderOAuthEvent, type PluginProviderOAuthPrompt } from "@pi-desktop/plugin-sdk";
import { BUILTIN_SPEECH_PROTOCOL_IDS } from "@pi-desktop/shared";
import { managedPresentationEvent } from "./plugin-managed-events";
import { PluginSocketError } from "./plugin-websocket";
import { HOST_API_ALLOWLIST, PLUGIN_COMMAND_TIMEOUT_MS, PLUGIN_TOOL_TIMEOUT_MS, apiError, normalizePlanSafeActions, normalizePluginMessageWriteInput, normalizePluginSessionInput, normalizePluginUsageListTurnsInput } from "./plugin-runtime-support";
import type { LoadedPlugin } from "./plugin-runtime-support";
import type { RuntimeInternals } from "./plugin-runtime-internal";

type Host = Pick<RuntimeInternals,
  | "assertHasOAuthProvider"
  | "assertPermission"
  | "assertSessionScope"
  | "assertSessionWriteScope"
  | "assertSocketEgress"
  | "commands"
  | "hostApi"
  | "loaded"
  | "readActiveSession"
  | "readSessionContext"
  | "registerShortcut"
  | "runAgentComplete"
  | "sendToChild"
  | "services"
  | "sessionSource"
  | "speechAdapters"
  | "toolInvocations"
  | "tools"
>;

export async function dispatchHostCallImpl(
  this: Host,
  loaded: LoadedPlugin,
  api: string,
  args: unknown[],
): Promise<unknown> {
  const pluginId = loaded.manifest.id;
  switch (api) {
    case "commands.register": {
      const descriptor = (args[0] ?? {}) as {
        id?: string;
        title?: string;
        keywords?: string[];
        category?: string;
      };
      const id = String(descriptor.id ?? "");
      if (!id) throw apiError("INVALID_ARGUMENT", "command.id is required");
      const existing = this.commands.get(id);
      if (existing && existing.pluginId !== pluginId) {
        throw apiError("CONFLICT", `command is registered by another plugin: ${id}`);
      }
      this.commands.set(id, {
        id,
        title: String(descriptor.title ?? id),
        category: descriptor.category,
        keywords: descriptor.keywords,
        pluginId,
        run: async () => {
          const target = this.loaded.get(pluginId);
          if (!target?.child) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
          await this.sendToChild(
            target,
            { t: "call", method: "command.run", payload: { id } },
            PLUGIN_COMMAND_TIMEOUT_MS,
          );
        },
      });
      return { ok: true };
    }
    case "commands.unregister": {
      const id = String(args[0] ?? "");
      const command = this.commands.get(id);
      if (command && command.pluginId !== pluginId) {
        throw apiError("PERMISSION_DENIED", `command belongs to another plugin: ${id}`);
      }
      this.commands.delete(id);
      return { ok: true };
    }
    case "keyboard.registerGlobalShortcut": {
      this.assertPermission(loaded, "keyboard.globalShortcut");
      const descriptor = (args[0] ?? {}) as {
        id?: string;
        accelerator?: string;
        command?: string;
      };
      return this.registerShortcut(loaded, {
        id: String(descriptor.id ?? ""),
        accelerator: String(descriptor.accelerator ?? ""),
        command: String(descriptor.command ?? ""),
      });
    }
    case "keyboard.unregisterGlobalShortcut": {
      this.assertPermission(loaded, "keyboard.globalShortcut");
      const registry = this.services.pluginShortcuts;
      if (!registry) {
        throw apiError("UNSUPPORTED", "global shortcuts are unavailable in this host");
      }
      const id = String(args[0] ?? "");
      if (!id) throw apiError("INVALID_ARGUMENT", "shortcut.id is required");
      const removed = registry.unregister(pluginId, id);
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.unregister",
        ok: removed,
        ...(removed ? {} : { errorCode: "NOT_FOUND" }),
        ts: Date.now(),
      });
      return { ok: removed };
    }
    case "keyboard.listGlobalShortcuts": {
      this.assertPermission(loaded, "keyboard.globalShortcut");
      const registry = this.services.pluginShortcuts;
      if (!registry) return [];
      return registry.list(pluginId).map((entry) => ({
        id: entry.id,
        accelerator: entry.accelerator,
        command: entry.command,
        registered: true,
      }));
    }
    case "net.websocket.connect": {
      this.assertPermission(loaded, "net.websocket");
      const descriptor = (args[0] ?? {}) as {
        url?: string;
        headers?: Record<string, string>;
        protocols?: string[];
        timeoutMs?: number;
      };
      const url = String(descriptor.url ?? "");
      const registry = this.services.pluginSockets;
      if (!registry) {
        throw apiError("UNSUPPORTED", "real-time connections are unavailable in this host");
      }
      // Same allowlist, same chokepoint: a socket to an undeclared host is
      // refused before the transport is asked to open anything.
      this.assertSocketEgress(loaded, url);
      try {
        const result = await registry.connect({
          pluginId,
          url,
          headers: descriptor.headers,
          protocols: descriptor.protocols,
          timeoutMs:
            typeof descriptor.timeoutMs === "number" ? descriptor.timeoutMs : undefined,
        });
        this.services.audit?.({
          pluginId,
          api: "net.websocket.connect",
          ok: true,
          ts: Date.now(),
          url,
          socketId: result.socketId,
        });
        return result;
      } catch (error) {
        const code =
          error instanceof PluginSocketError ? error.code : "CONNECT_FAILED";
        this.services.audit?.({
          pluginId,
          api: "net.websocket.connect",
          ok: false,
          errorCode: code,
          ts: Date.now(),
          url,
        });
        throw apiError(code, (error as Error).message);
      }
    }
    case "net.websocket.send": {
      this.assertPermission(loaded, "net.websocket");
      const registry = this.services.pluginSockets;
      if (!registry) {
        throw apiError("UNSUPPORTED", "real-time connections are unavailable in this host");
      }
      const descriptor = (args[0] ?? {}) as {
        socketId?: string;
        data?: string | Uint8Array;
      };
      try {
        registry.send({
          pluginId,
          socketId: String(descriptor.socketId ?? ""),
          data: descriptor.data ?? "",
        });
        return { ok: true };
      } catch (error) {
        // Sends are frequent enough that auditing every one would drown the
        // log; only refusals are recorded, and they name no payload.
        if (error instanceof PluginSocketError) {
          this.services.audit?.({
            pluginId,
            api: "net.websocket.send",
            ok: false,
            errorCode: error.code,
            ts: Date.now(),
          });
          throw apiError(error.code, error.message);
        }
        throw error;
      }
    }
    case "net.websocket.close": {
      this.assertPermission(loaded, "net.websocket");
      const registry = this.services.pluginSockets;
      if (!registry) {
        throw apiError("UNSUPPORTED", "real-time connections are unavailable in this host");
      }
      const descriptor = (args[0] ?? {}) as {
        socketId?: string;
        code?: number;
        reason?: string;
      };
      try {
        registry.close({
          pluginId,
          socketId: String(descriptor.socketId ?? ""),
          code: typeof descriptor.code === "number" ? descriptor.code : undefined,
          reason: typeof descriptor.reason === "string" ? descriptor.reason : undefined,
        });
        this.services.audit?.({
          pluginId,
          api: "net.websocket.close",
          ok: true,
          ts: Date.now(),
          socketId: descriptor.socketId,
        });
        return { ok: true };
      } catch (error) {
        const code = error instanceof PluginSocketError ? error.code : "NOT_FOUND";
        this.services.audit?.({
          pluginId,
          api: "net.websocket.close",
          ok: false,
          errorCode: code,
          ts: Date.now(),
        });
        throw apiError(code, (error as Error).message);
      }
    }
    case "agent.registerTool": {
      this.assertPermission(loaded, "agent.tool.register");
      const descriptor = (args[0] ?? {}) as {
        name?: string;
        description?: string;
        risk?: string;
        schema?: unknown;
        planSafeActions?: unknown;
      };
      const name = String(descriptor.name ?? "");
      if (!name) throw apiError("INVALID_ARGUMENT", "tool.name is required");
      const fullName = pluginToolName(pluginId, name);
      const planSafeActions = normalizePlanSafeActions(
        descriptor.planSafeActions,
        descriptor.schema,
        name,
      );
      this.tools.set(fullName, {
        fullName,
        pluginId,
        name,
        description: String(descriptor.description ?? ""),
        risk: descriptor.risk,
        schema: descriptor.schema,
        planSafeActions,
        execute: async (toolArgs, ctx) => {
          // Plan/Goal mode only allows declared plan-safe actions. The
          // runtime normally hides unsafe tools from the model, but the
          // host must still reject a stray call (ADR 0211).
          if (ctx?.mode === "plan" || ctx?.mode === "goal") {
            const allowed = planSafeActions;
            if (allowed.length === 0) {
              throw apiError(
                "PERMISSION_DENIED",
                `plugin tool ${name} is not available in ${ctx.mode} mode`,
              );
            }
            const action =
              toolArgs && typeof toolArgs === "object" && !Array.isArray(toolArgs)
                ? (toolArgs as { action?: unknown }).action
                : undefined;
            if (typeof action !== "string" || !allowed.includes(action)) {
              throw apiError(
                "PERMISSION_DENIED",
                `plugin tool ${name} action ${JSON.stringify(action)} is not allowed in ${ctx.mode} mode`,
              );
            }
          }
          const target = this.loaded.get(pluginId);
          if (!target?.child || target !== loaded || target.disposing) {
            throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
          }
          const sessionId = String(ctx?.sessionId ?? "");
          const invocation = this.toolInvocations.begin(target, {
            pluginId,
            sessionId,
            toolName: name,
            turnId: ctx?.turnId,
            signal: ctx?.signal,
          });
          try {
            return await this.sendToChild(
                target,
                {
                  t: "call",
                  method: "tool.execute",
                  invocationId: invocation.id,
                  payload: {
                    name,
                    args: toolArgs,
                    sessionId,
                    turnId: ctx?.turnId,
                    mode: ctx?.mode,
                    modelKey: ctx?.modelKey,
                    thinkingLevel: ctx?.thinkingLevel,
                  },
                },
                PLUGIN_TOOL_TIMEOUT_MS,
                invocation.signal,
            );
          } catch (error) {
            this.toolInvocations.cancel(invocation, error);
            throw error;
          } finally {
            this.toolInvocations.finish(invocation);
          }
        },
      });
      return { ok: true };
    }
    case "agent.unregisterTool": {
      this.tools.delete(pluginToolName(pluginId, String(args[0] ?? "")));
      return { ok: true };
    }
    case "speech.registerAdapter": {
      this.assertPermission(loaded, "speech.adapter.register");
      const descriptor = (args[0] ?? {}) as {
        protocol?: string;
        label?: string;
        roles?: unknown;
      };
      const protocol = String(descriptor.protocol ?? "").trim();
      if (!/^[a-z][a-z0-9._-]{0,63}$/.test(protocol)) {
        throw apiError("INVALID_ARGUMENT", "speech protocol is invalid");
      }
      if ((BUILTIN_SPEECH_PROTOCOL_IDS as readonly string[]).includes(protocol)) {
        throw apiError("CONFLICT", "speech protocol is reserved");
      }
      const existing = this.speechAdapters.get(protocol);
      if (existing && existing.pluginId !== pluginId) {
        throw apiError("CONFLICT", `speech protocol in use: ${protocol}`);
      }
      const roles = Array.isArray(descriptor.roles)
        ? descriptor.roles.filter((role): role is "transcribe" | "synthesize" =>
            role === "transcribe" || role === "synthesize",
          )
        : [];
      if (roles.length === 0) throw apiError("INVALID_ARGUMENT", "speech roles are required");
      this.speechAdapters.set(protocol, {
        protocol,
        label: String(descriptor.label ?? protocol),
        roles: [...new Set(roles)],
        pluginId,
      });
      this.services.audit?.({
        pluginId,
        api: "speech.registerAdapter",
        ok: true,
        ts: Date.now(),
        protocol,
      });
      return { ok: true };
    }
    case "speech.unregisterAdapter": {
      const protocol = String(args[0] ?? "").trim();
      const existing = this.speechAdapters.get(protocol);
      if (existing?.pluginId === pluginId) this.speechAdapters.delete(protocol);
      return { ok: true };
    }
    case "models.list": {
      this.assertPermission(loaded, "models.list");
      const models = (await this.services.listModels?.()) ?? [];
      this.services.audit?.({
        pluginId,
        api: "models.list",
        ok: true,
        count: models.length,
        ts: Date.now(),
      });
      return models;
    }
    case "session.getLlmContext": {
      return this.readSessionContext(loaded);
    }
    case "session.getActive": {
      // The selected session, not a session the plugin names: the host
      // reports what the user is looking at and refuses to address anything
      // else (spec 07-plugins/03 §session).
      return this.readActiveSession(loaded);
    }
    case "session.getAutoTitleContext": {
      this.assertPermission(loaded, "session.autoTitle");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      if (!sessionId || sessionId.length > 128) {
        throw apiError("INVALID_PARAMS", "sessionId must be a non-empty string");
      }
      if (!this.services.session?.getAutoTitleContext) {
        throw apiError("UNSUPPORTED", "host api not available: session.getAutoTitleContext");
      }
      const context = await this.services.session.getAutoTitleContext(
        loaded.manifest.id,
        { sessionId },
      );
      this.services.audit?.({
        pluginId,
        api,
        ok: true,
        sessionId,
        ts: Date.now(),
      });
      return context;
    }
    case "session.setAutoTitle": {
      this.assertPermission(loaded, "session.autoTitle");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      const expectedTitle = typeof input.expectedTitle === "string" ? input.expectedTitle : "";
      const title = typeof input.title === "string" ? input.title : "";
      if (!sessionId || sessionId.length > 128 || !expectedTitle || !title) {
        throw apiError("INVALID_PARAMS", "sessionId, expectedTitle and title are required");
      }
      if ([...expectedTitle].length > 80 || [...title].length > 80) {
        throw apiError("LIMIT_EXCEEDED", "session title exceeds 80 characters");
      }
      if (!this.services.session?.setAutoTitle) {
        throw apiError("UNSUPPORTED", "host api not available: session.setAutoTitle");
      }
      const result = await this.services.session.setAutoTitle(loaded.manifest.id, {
        sessionId,
        expectedTitle,
        title,
      }) as { updated?: unknown };
      this.services.audit?.({
        pluginId,
        api,
        ok: true,
        sessionId,
        updated: result?.updated === true,
        ts: Date.now(),
      });
      return result;
    }
    case "session.emitManagedEvent": {
      this.assertPermission(loaded, "session.manage.own");
      const event = managedPresentationEvent(args[0]);
      const session = this.services.session;
      if (!session?.managedOwner || !session.emitManagedEvent) throw apiError("UNSUPPORTED", "Managed presentation is unavailable");
      const owner = await session.managedOwner(event.sessionId);
      this.assertPermission(loaded, "session.manage.own");
      if (loaded.disposing || this.loaded.get(pluginId) !== loaded) throw apiError("PLUGIN_UNLOADED", "Plugin is not available");
      if (owner !== pluginId) throw apiError("PERMISSION_DENIED", "Session is not managed by this plugin");
      session.emitManagedEvent(event);
      return { delivered: true };
    }
    case "session.setManagedModel": {
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "Plugin is not available");
      }
      this.assertPermission(loaded, "session.manage.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!this.services.session?.setManagedModel) {
        throw apiError("UNSUPPORTED", "host api not available: session.setManagedModel");
      }
      return this.services.session.setManagedModel(pluginId, input);
    }
    case "session.readManagedAttachment": {
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "Plugin is not available");
      }
      this.assertPermission(loaded, "session.manage.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!this.services.session?.readManagedAttachment) {
        throw apiError("UNSUPPORTED", "host api not available: session.readManagedAttachment");
      }
      return this.services.session.readManagedAttachment(pluginId, input);
    }
    case "session.beginManagedAttachment": {
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "Plugin is not available");
      }
      this.assertPermission(loaded, "session.manage.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!this.services.session?.beginManagedAttachment) {
        throw apiError("UNSUPPORTED", "host api not available: session.beginManagedAttachment");
      }
      return this.services.session.beginManagedAttachment(pluginId, input);
    }
    case "session.writeManagedAttachment": {
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "Plugin is not available");
      }
      this.assertPermission(loaded, "session.manage.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!this.services.session?.writeManagedAttachment) {
        throw apiError("UNSUPPORTED", "host api not available: session.writeManagedAttachment");
      }
      return this.services.session.writeManagedAttachment(pluginId, input);
    }
    case "session.commitManagedAttachment": {
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "Plugin is not available");
      }
      this.assertPermission(loaded, "session.manage.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!this.services.session?.commitManagedAttachment) {
        throw apiError("UNSUPPORTED", "host api not available: session.commitManagedAttachment");
      }
      return this.services.session.commitManagedAttachment(pluginId, input);
    }
    case "session.createManaged":
    case "session.appendManaged": {
      if (this.loaded.get(pluginId) !== loaded ||
          (loaded.disposing && (api === "session.createManaged" || !loaded.cleanupActive))) {
        throw apiError("PLUGIN_UNLOADED", "Plugin is not available");
      }
      this.assertPermission(loaded, "session.manage.own");
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (api === "session.createManaged") {
        const source = this.sessionSource(loaded, input.source);
        input.sourceLabel = source.label;
        if (input.projectId !== undefined && input.projectId !== null) this.assertPermission(loaded, "project.create");
      }
      const operation = api === "session.createManaged" ? this.services.session?.createManaged : this.services.session?.appendManaged;
      if (!operation) throw apiError("UNSUPPORTED", `host api not available: ${api}`);
      return operation(pluginId, input);
    }
    case "session.import": {
      this.assertPermission(loaded, "session.import");
      const input = normalizePluginSessionInput(args[0] ?? {}, "import");
      if (input.projectId !== undefined && input.projectId !== null) {
        this.assertPermission(loaded, "project.create");
      }
      const source = this.sessionSource(loaded, input.source);
      input.sourceLabel = source.label;
      if (!this.services.session?.import) {
        throw apiError("UNSUPPORTED", "host api not available: session.import");
      }
      return this.services.session.import(loaded.manifest.id, input);
    }
    case "session.importBatch": {
      this.assertPermission(loaded, "session.import");
      const input = normalizePluginSessionInput(args[0] ?? {}, "batch");
      const items = Array.isArray(input.sessions) ? input.sessions : [];
      if (items.some((item) => item && typeof item === "object" &&
        (item as Record<string, unknown>).projectId !== undefined &&
        (item as Record<string, unknown>).projectId !== null)) {
        this.assertPermission(loaded, "project.create");
      }
      const source = this.sessionSource(loaded, input.source);
      input.sourceLabel = source.label;
      if (!this.services.session?.importBatch) {
        throw apiError("UNSUPPORTED", "host api not available: session.importBatch");
      }
      return this.services.session.importBatch(loaded.manifest.id, input);
    }
    case "project.create": {
      this.assertPermission(loaded, "project.create");
      const input = args[0];
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw apiError("INVALID_PARAMS", "project input must be an object");
      }
      const path = (input as Record<string, unknown>).path;
      if (typeof path !== "string" || !path.trim() || [...path].length > 4096) {
        throw apiError("INVALID_PARAMS", "project path must be a non-empty string");
      }
      if (!this.services.project?.create) {
        throw apiError("UNSUPPORTED", "host api not available: project.create");
      }
      return this.services.project.create(loaded.manifest.id, { path: path.trim() });
    }
    case "providers.oauth.prompt": {
      this.assertPermission(loaded, "provider.oauth");
      this.assertHasOAuthProvider(loaded);
      const loginId = args[0];
      const input = args[1];
      if (typeof loginId !== "string" || !loginId || !input || typeof input !== "object") {
        throw apiError("INVALID_ARGUMENT", "provider OAuth prompt requires a loginId and request");
      }
      if (!this.services.providerOAuthPrompt) {
        throw apiError("UNSUPPORTED", "provider OAuth prompts are unavailable in this host");
      }
      this.services.audit?.({ pluginId, api, ok: true, ts: Date.now(), kind: "prompt" });
      return this.services.providerOAuthPrompt(pluginId, loginId, input as PluginProviderOAuthPrompt);
    }
    case "providers.oauth.notify": {
      this.assertPermission(loaded, "provider.oauth");
      this.assertHasOAuthProvider(loaded);
      const loginId = args[0];
      const event = args[1];
      if (typeof loginId !== "string" || !loginId || !event || typeof event !== "object") {
        throw apiError("INVALID_ARGUMENT", "provider OAuth notification requires a loginId and event");
      }
      if (!this.services.providerOAuthNotify) {
        throw apiError("UNSUPPORTED", "provider OAuth notifications are unavailable in this host");
      }
      const kind = (event as { kind?: unknown }).kind;
      if (!new Set(["info", "authUrl", "deviceCode", "progress"]).has(String(kind))) {
        throw apiError("INVALID_ARGUMENT", "unsupported provider OAuth event");
      }
      this.services.audit?.({ pluginId, api, ok: true, ts: Date.now(), kind });
      return this.services.providerOAuthNotify(pluginId, loginId, event as PluginProviderOAuthEvent);
    }
    case "session.list": {
      const scope = this.assertSessionScope(loaded, "read", api);
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      // A declared source only bounds the `.own` importer; `.all` reaches every
      // session but has no source declaration to check it against.
      if (scope === "own" && input.source !== undefined) {
        this.sessionSource(loaded, input.source);
      }
      if (!this.services.session?.list) {
        throw apiError("UNSUPPORTED", "host api not available: session.list");
      }
      return this.services.session.list(loaded.manifest.id, { ...input, scope });
    }
    case "session.get": {
      const scope = this.assertSessionScope(loaded, "read", api);
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!this.services.session?.get) {
        throw apiError("UNSUPPORTED", "host api not available: session.get");
      }
      return this.services.session.get(loaded.manifest.id, { ...input, scope });
    }
    case "session.listMessages": {
      const scope = this.assertSessionScope(loaded, "read", api);
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!this.services.session?.listMessages) {
        throw apiError("UNSUPPORTED", "host api not available: session.listMessages");
      }
      return this.services.session.listMessages(loaded.manifest.id, { ...input, scope });
    }
    case "session.rename": {
      const scope = this.assertSessionScope(loaded, "update", api);
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!this.services.session?.rename) {
        throw apiError("UNSUPPORTED", "host api not available: session.rename");
      }
      return this.services.session.rename(loaded.manifest.id, { ...input, scope });
    }
    case "session.delete": {
      const scope = this.assertSessionScope(loaded, "delete", api);
      const input = normalizePluginSessionInput(args[0] ?? {}, "other");
      if (!this.services.session?.delete) {
        throw apiError("UNSUPPORTED", "host api not available: session.delete");
      }
      return this.services.session.delete(loaded.manifest.id, { ...input, scope });
    }
    // Message-level writes (ADR 0351). These have no `.own` form: rewriting a
    // transcript is only ever an `.all` capability, so each case names its
    // grant directly.
    case "session.appendMessage": {
      const scope = this.assertSessionWriteScope(loaded, "appendMessage", api);
      const input = normalizePluginMessageWriteInput(args[0] ?? {}, "message");
      if (!this.services.session?.appendMessage) {
        throw apiError("UNSUPPORTED", "host api not available: session.appendMessage");
      }
      return this.services.session.appendMessage(loaded.manifest.id, { ...input, scope });
    }
    case "session.replaceMessages": {
      const scope = this.assertSessionWriteScope(loaded, "replaceMessages", api);
      const input = normalizePluginMessageWriteInput(args[0] ?? {}, "messages");
      if (!this.services.session?.replaceMessages) {
        throw apiError("UNSUPPORTED", "host api not available: session.replaceMessages");
      }
      return this.services.session.replaceMessages(loaded.manifest.id, { ...input, scope });
    }
    case "session.deleteMessage": {
      const scope = this.assertSessionWriteScope(loaded, "deleteMessage", api);
      const input = normalizePluginMessageWriteInput(args[0] ?? {}, "messageId");
      if (!this.services.session?.deleteMessage) {
        throw apiError("UNSUPPORTED", "host api not available: session.deleteMessage");
      }
      return this.services.session.deleteMessage(loaded.manifest.id, { ...input, scope });
    }
    case "session.truncateFrom": {
      const scope = this.assertSessionWriteScope(loaded, "truncateFrom", api);
      const input = normalizePluginMessageWriteInput(args[0] ?? {}, "truncate");
      if (!this.services.session?.truncateFrom) {
        throw apiError("UNSUPPORTED", "host api not available: session.truncateFrom");
      }
      return this.services.session.truncateFrom(loaded.manifest.id, { ...input, scope });
    }
    case "usage.listTurns": {
      // Read-only completed-turn facts (spec 07-plugins/03 §usage): flat
      // counters and identifiers, no message body, no write path. Every
      // dashboard shape stays the plugin's own computation.
      this.assertPermission(loaded, "usage.read");
      const input = normalizePluginUsageListTurnsInput(args[0]);
      if (!this.services.usage?.listTurns) {
        throw apiError("UNSUPPORTED", "host api not available: usage.listTurns");
      }
      return this.services.usage.listTurns(loaded.manifest.id, input);
    }
    case "agent.complete": {
      return this.runAgentComplete(loaded, (args[0] ?? {}) as PluginCompleteInput);
    }
    default: {
      if (!HOST_API_ALLOWLIST.has(api)) {
        this.services.audit?.({
          pluginId,
          api,
          ok: false,
          errorCode: "UNSUPPORTED",
          ts: Date.now(),
        });
        throw apiError("UNSUPPORTED", `host api not available: ${api}`);
      }
      const [group, member] = api.split(".");
      const groups: Record<string, Record<string, unknown>> = this.hostApi(loaded);
      const target = groups[group]?.[member];
      if (typeof target !== "function") {
        throw apiError("UNSUPPORTED", `host api not available: ${api}`);
      }
      return target(...args);
    }
  }
}
