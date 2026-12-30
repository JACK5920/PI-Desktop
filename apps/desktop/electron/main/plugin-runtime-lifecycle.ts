// Extracted from DesktopAgentRuntime (runtime.ts).
// The functions receive the runtime as their first argument so the class keeps
// a single owner of state while this module owns one cohesive responsibility.

import type { PluginRuntime } from "./plugin-runtime";
import { readFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { getModuleDirectory } from "./module-path";
import { resolveFsAccess, validateManifest, type PluginManifest } from "@pi-desktop/plugin-sdk";
import { type PluginServiceStatus } from "@pi-desktop/shared";
import { repairImportedExtensionWrapper } from "./imported-plugin-wrapper";
import { migrateLegacyPromptEnhancementSettings, PROMPT_ENHANCEMENT_PLUGIN_ID } from "./plugin-prompt-enhancement-migration";
import { MAX_SERVICES_PER_PLUGIN, MAX_SERVICE_RESTARTS, PLUGIN_DISPOSE_ALL_TIMEOUT_MS, PLUGIN_HOOK_TIMEOUT_MS, PLUGIN_LOAD_TIMEOUT_MS, PLUGIN_SHUTDOWN_HOOK_TIMEOUT_MS, PLUGIN_UNLOAD_HOOK_TIMEOUT_MS, SERVICE_RESTART_BASE_MS, SERVICE_RESTART_MAX_DELAY_MS, SERVICE_START_TIMEOUT_MS, apiError, childExitHex, childExitLabel, childExitUnsigned, pluginCallErrorCode, readDeclaredAccess, resolveInsidePlugin, serviceStateKey, spawnUtilityProcess, widenedFsScope } from "./plugin-runtime-support";
import type { LoadedPlugin, PluginApiError } from "./plugin-runtime-support";

type RuntimeHost = Pick<PluginRuntime, "devPlugins" | "loaded" | "mcpCalls" | "reloading" | "restarting" | "restarts" | "serviceStates" | "services" | "toolInvocations" | "watcher" | "cancelRestarts" | "clearContributions" | "declaredServices" | "dispatchHostCall" | "disposePlugin" | "disposeWatchers" | "handleChildExit" | "handleChildMessage" | "loadFromPath" | "markServices" | "pluginDataDir" | "registerAgentExtensions" | "registerDeclaredShortcuts" | "registerMcpServers" | "registerSkills" | "registerThemes" | "rejectPending" | "restartAfterCrash" | "scheduleHealthyReset" | "sendToChild" | "setServiceState" | "startServices" | "stopServices" | "superviseCrash" | "unload">;

/**
   * Start the plugin's resident services once `onLoad` returned, so the plugin
   * has had its chance to call `pi.services.register` (spec 07 §5).
   *
   * A service that refuses to start is marked failed and left alone: the plugin
   * itself stays loaded, because its commands and tools may still work.
   */
export async function startServicesImpl(rtHost: RuntimeHost, loaded: LoadedPlugin): Promise<void> {
    const all = loaded.manifest.contributes?.services ?? [];
    if (!all.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("background.service")) {
      rtHost.services.audit?.({
        pluginId,
        api: "plugin.services.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: all.length,
        ts: Date.now(),
      });
      return;
    }
    if (all.length > MAX_SERVICES_PER_PLUGIN) {
      rtHost.services.audit?.({
        pluginId,
        api: "plugin.services.skipped",
        ok: false,
        errorCode: "LIMIT_EXCEEDED",
        count: all.length - MAX_SERVICES_PER_PLUGIN,
        ts: Date.now(),
      });
    }
    const restarts = rtHost.restarts.get(pluginId)?.attempts ?? 0;
    for (const service of rtHost.declaredServices(loaded)) {
      const label = service.label || service.id;
      rtHost.setServiceState({
        pluginId,
        serviceId: service.id,
        label,
        state: "starting",
        restarts,
      });
      try {
        await rtHost.sendToChild(
          loaded,
          { t: "call", method: "service.start", payload: { id: service.id } },
          SERVICE_START_TIMEOUT_MS,
        );
        rtHost.setServiceState({
          pluginId,
          serviceId: service.id,
          label,
          state: "running",
          restarts,
        });
        rtHost.services.audit?.({
          pluginId,
          api: "plugin.service.start",
          ok: true,
          serviceId: service.id,
          ts: Date.now(),
        });
      } catch (error) {
        rtHost.setServiceState({
          pluginId,
          serviceId: service.id,
          label,
          state: "failed",
          restarts,
          message: (error as Error).message,
        });
        rtHost.services.audit?.({
          pluginId,
          api: "plugin.service.start",
          ok: false,
          serviceId: service.id,
          errorCode: (error as PluginApiError).code ?? "SERVICE_START_FAILED",
          message: (error as Error).message,
          ts: Date.now(),
        });
      }
    }
    // Surviving the grace window means the backoff can start from zero again.
    if (restarts > 0) rtHost.scheduleHealthyReset(pluginId);
  
}

/** Ask the child to stop its services, then forget them: the plugin is going. */
export async function stopServicesImpl(rtHost: RuntimeHost, loaded: LoadedPlugin): Promise<void> {
    const pluginId = loaded.manifest.id;
    for (const service of rtHost.declaredServices(loaded)) {
      const key = serviceStateKey(pluginId, service.id);
      const current = rtHost.serviceStates.get(key);
      if (!current) continue;
      if (current.state === "running" || current.state === "starting") {
        try {
          await rtHost.sendToChild(
            loaded,
            { t: "call", method: "service.stop", payload: { id: service.id } },
            PLUGIN_HOOK_TIMEOUT_MS,
          );
        } catch {
          // The child is killed right after this; a stuck stop must not block.
        }
      }
      rtHost.serviceStates.delete(key);
      rtHost.services.onServiceChange?.({ ...current, state: "stopped", updatedAt: Date.now() });
      rtHost.services.audit?.({
        pluginId,
        api: "plugin.service.stop",
        ok: true,
        serviceId: service.id,
        ts: Date.now(),
      });
    }
  
}

export function markServicesImpl(rtHost: RuntimeHost, loaded: LoadedPlugin, state: PluginServiceStatus["state"], restarts: number, message?: string): void {
    for (const service of rtHost.declaredServices(loaded)) {
      rtHost.setServiceState({
        pluginId: loaded.manifest.id,
        serviceId: service.id,
        label: service.label || service.id,
        state,
        restarts,
        ...(message ? { message } : {}),
      });
    }
  
}

/**
   * A crashed host process takes its resident services down with it. Restart it
   * with exponential backoff, and after `MAX_SERVICE_RESTARTS` leave the plugin
   * down rather than spin forever — the failed state is what the user sees.
   */
export function superviseCrashImpl(rtHost: RuntimeHost, loaded: LoadedPlugin, code: number): void {
    const pluginId = loaded.manifest.id;
    const declared = rtHost.declaredServices(loaded);
    if (!declared.length) return;
    const record = rtHost.restarts.get(pluginId) ?? { attempts: 0 };
    if (record.healthy) clearTimeout(record.healthy);
    record.healthy = undefined;
    rtHost.markServices(loaded, "failed", record.attempts, `plugin host process exited (${childExitLabel(code)})`);

    const restartable =
      loaded.permissions.has("background.service") &&
      declared.some((service) => service.autoRestart !== false);
    if (!restartable) return;

    record.attempts += 1;
    rtHost.restarts.set(pluginId, record);
    if (record.attempts > MAX_SERVICE_RESTARTS) {
      rtHost.markServices(loaded, "failed", record.attempts - 1, "restart limit reached");
      rtHost.services.audit?.({
        pluginId,
        api: "plugin.service.restart",
        ok: false,
        errorCode: "LIMIT_EXCEEDED",
        attempts: record.attempts - 1,
        ts: Date.now(),
      });
      return;
    }
    const delayMs = Math.min(
      SERVICE_RESTART_BASE_MS * 2 ** (record.attempts - 1),
      SERVICE_RESTART_MAX_DELAY_MS,
    );
    rtHost.services.audit?.({
      pluginId,
      api: "plugin.service.restart.scheduled",
      ok: true,
      attempt: record.attempts,
      delayMs,
      ts: Date.now(),
    });
    record.timer = setTimeout(() => {
      record.timer = undefined;
      void rtHost.restartAfterCrash(loaded, record.attempts);
    }, delayMs);
  
}

export async function restartAfterCrashImpl(rtHost: RuntimeHost, loaded: LoadedPlugin, attempt: number): Promise<void> {
    const pluginId = loaded.manifest.id;
    // The user may have re-enabled or removed the plugin while we waited.
    if (rtHost.loaded.has(pluginId) || !existsSync(loaded.path)) return;
    rtHost.restarting.add(pluginId);
    try {
      await rtHost.loadFromPath(loaded.path, [...loaded.permissions]);
      rtHost.services.audit?.({
        pluginId,
        api: "plugin.service.restart",
        ok: true,
        attempt,
        ts: Date.now(),
      });
    } catch (error) {
      rtHost.markServices(loaded, "failed", attempt, (error as Error).message);
      rtHost.services.audit?.({
        pluginId,
        api: "plugin.service.restart",
        ok: false,
        attempt,
        errorCode: (error as PluginApiError).code ?? "PLUGIN_LOAD_FAILED",
        message: (error as Error).message,
        ts: Date.now(),
      });
    } finally {
      rtHost.restarting.delete(pluginId);
    }
  
}

export function handleChildExitImpl(rtHost: RuntimeHost, loaded: LoadedPlugin, code: number): void {
    loaded.agentSubscriptions.clear();
    rtHost.toolInvocations.cancelOwner(loaded, "Plugin host process exited");
    if (loaded.disposing) return;
    if (rtHost.loaded.get(loaded.manifest.id) !== loaded) return;
    const pluginId = loaded.manifest.id;
    // The exit code is the diagnosis for a crash report: a Windows hard fault
    // (0xC0000005 and friends) and a plugin's own process.exit(1) are different
    // bugs. Do not copy plugin stdout/stderr into user-visible errors or crash
    // audit records because plugin output may contain workspace data or secrets.
    const detail = childExitLabel(code);
    const exitCode = childExitUnsigned(code);
    const exitCodeHex = childExitHex(code);
    rtHost.rejectPending(
      loaded,
      apiError(
        "PLUGIN_CRASHED",
        `plugin host process exited: ${pluginId} (${detail})`,
      ),
    );
    rtHost.clearContributions(pluginId);
    rtHost.loaded.delete(pluginId);
    void rtHost.services.closePanel(pluginId);
    rtHost.services.audit?.({
      pluginId,
      api: "plugin.crash",
      ok: false,
      errorCode: "PLUGIN_CRASHED",
      exitCode,
      ...(exitCodeHex ? { exitCodeHex } : {}),
      ts: Date.now(),
    });
    rtHost.services.showToast(`Plugin stopped unexpectedly: ${loaded.manifest.name}`, "error");
    rtHost.services.onPluginCrash?.({
      pluginId,
      name: loaded.manifest.name,
      exitCode,
      ...(exitCodeHex ? { exitCodeHex } : {}),
    });
    rtHost.superviseCrash(loaded, code);
  
}

export function handleChildMessageImpl(rtHost: RuntimeHost, loaded: LoadedPlugin, message: any): void {
    if (!message || typeof message !== "object") return;
    if (message.t === "res") {
      const entry = loaded.pending.get(message.id);
      if (!entry) return;
      loaded.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.value);
      else entry.reject(apiError(message.error?.code ?? "UNKNOWN", message.error?.message ?? "plugin call failed"));
      return;
    }
    if (message.t === "log") {
      rtHost.services.audit?.({
        pluginId: loaded.manifest.id,
        api: "plugin.log",
        level: message.level,
        message: String(message.message ?? ""),
        ts: Date.now(),
      });
      return;
    }
    if (message.t === "call") {
      void rtHost.toolInvocations.run(loaded, message.invocationId, async () => {
        if (rtHost.loaded.get(loaded.manifest.id) !== loaded) {
          throw apiError("PLUGIN_UNLOADED", "Plugin host process is no longer active");
        }
        return rtHost.dispatchHostCall(loaded, String(message.api ?? ""), message.args ?? []);
      })
        .then((value) =>
          loaded.child?.postMessage({ t: "res", id: message.id, ok: true, value: value ?? null }),
        )
        .catch((error: PluginApiError) =>
          loaded.child?.postMessage({
            t: "res",
            id: message.id,
            ok: false,
            error: {
              code: pluginCallErrorCode(error),
              message: error?.message ?? String(error),
            },
          }),
        );
    }
  
}

// --- plugin host process plumbing -------------------------------------
export function sendToChildImpl(rtHost: RuntimeHost, loaded: LoadedPlugin, message: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const child = loaded.child;
    if (!child) {
      return Promise.reject(apiError("NOT_FOUND", `plugin host process gone: ${loaded.manifest.id}`));
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = `h${loaded.nextCallId++}`;
    return new Promise((resolvePromise, rejectPromise) => {
      const cancelChild = (error: Error) => {
        const cancellation = typeof message.invocationId === "string"
          ? { invocationId: message.invocationId }
          : { callId: id };
        try {
          child.postMessage({ t: "cancel", ...cancellation, reason: error.message });
        } catch {
          // The process may already be gone; the host still revokes the call.
        }
      };
      const abort = () => {
        const error = signal?.reason instanceof Error
          ? signal.reason
          : apiError("PLUGIN_TOOL_ABORTED", "Plugin tool execution aborted");
        loaded.pending.get(id)?.reject(error);
        cancelChild(error);
      };
      const cleanup = () => {
        clearTimeout(timer);
        loaded.pending.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      const timer = setTimeout(() => {
        const error = apiError("TIMEOUT", `plugin ${loaded.manifest.id} did not answer ${String(message.t)}`);
        loaded.pending.get(id)?.reject(error);
        cancelChild(error);
      }, timeoutMs);
      loaded.pending.set(id, {
        resolve: (value) => { cleanup(); resolvePromise(value); },
        reject: (error) => { cleanup(); rejectPromise(error); },
        timer,
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        child.postMessage({ ...message, id });
      } catch (error) {
        loaded.pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  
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
export async function disposeAllImpl(rtHost: RuntimeHost): Promise<void> {
    rtHost.mcpCalls.cancelAll();
    const loadedPlugins = [...rtHost.loaded.values()];
    // Mark first, in one pass: a child that dies while a sibling is still
    // stopping must already be covered by the guard in `handleChildExit`.
    for (const loaded of loadedPlugins) {
      loaded.disposing = true;
      rtHost.toolInvocations.cancelOwner(loaded, "Application shutting down");
      rtHost.cancelRestarts(loaded.manifest.id);
    }
    rtHost.disposeWatchers();
    await Promise.race([
      Promise.allSettled(loadedPlugins.map((loaded) => rtHost.disposePlugin(loaded))),
      new Promise((resolve) => setTimeout(resolve, PLUGIN_DISPOSE_ALL_TIMEOUT_MS).unref?.()),
    ]);
    // Whatever survived the budget is killed outright; the app is going away.
    for (const loaded of loadedPlugins) {
      loaded.cleanupActive = false;
      loaded.agentSubscriptions.clear();
      try {
        loaded.child?.kill();
      } catch {
        // Already gone.
      }
    }
    rtHost.loaded.clear();
    rtHost.serviceStates.clear();
  
}

/** Stop one plugin's services and run its unload hook, for `disposeAll`. */
export async function disposePluginImpl(rtHost: RuntimeHost, loaded: LoadedPlugin): Promise<void> {
    const pluginId = loaded.manifest.id;
    await rtHost.stopServices(loaded);
    if (!loaded.child) return;
    loaded.cleanupActive = true;
    try {
      await rtHost.sendToChild(
        loaded,
        { t: "call", method: "lifecycle.unload", payload: {} },
        PLUGIN_SHUTDOWN_HOOK_TIMEOUT_MS,
      );
    } catch {
      // A stuck or already-dead child must never block quit.
    } finally {
      loaded.cleanupActive = false;
    }
    loaded.agentSubscriptions.clear();
    rtHost.rejectPending(loaded, apiError("PLUGIN_UNLOADED", `plugin unloaded: ${pluginId}`));
    rtHost.clearContributions(pluginId);
  
}

/** Deregister contributions, run `onUnload` in the child, then stop it. */
export async function unloadImpl(rtHost: RuntimeHost, pluginId: string): Promise<void> {
    const loaded = rtHost.loaded.get(pluginId);
    if (loaded) {
      loaded.disposing = true;
      rtHost.toolInvocations.cancelOwner(loaded, "Plugin unloaded");
      // An explicit stop ends supervision; a supervisor-driven reload keeps it.
      if (!rtHost.restarting.has(pluginId)) rtHost.cancelRestarts(pluginId);
      await rtHost.stopServices(loaded);
    }
    if (loaded?.child) {
      loaded.disposing = true;
      loaded.cleanupActive = true;
      try {
        await rtHost.sendToChild(
          loaded,
          { t: "call", method: "lifecycle.unload", payload: {} },
          PLUGIN_UNLOAD_HOOK_TIMEOUT_MS,
        );
      } catch {
        // A stuck or already-dead child must never block teardown.
      } finally {
        loaded.cleanupActive = false;
      }
      loaded.agentSubscriptions.clear();
      rtHost.rejectPending(loaded, apiError("PLUGIN_UNLOADED", `plugin unloaded: ${pluginId}`));
      try {
        loaded.child.kill();
      } catch {
        // Already gone.
      }
    }
    rtHost.clearContributions(pluginId);
    rtHost.loaded.delete(pluginId);
    // A reload unloads before it loads; its watch has to outlive that, and so
    // does the permission ceiling it reloads against.
    if (!rtHost.reloading.has(pluginId)) {
      rtHost.watcher.remove(pluginId);
      rtHost.devPlugins.delete(pluginId);
    }
    await rtHost.services.closePanel(pluginId);
    rtHost.services.onPluginUnload?.(pluginId);
    if (loaded) {
      rtHost.services.audit?.({ pluginId, api: "plugin.unload", ok: true, ts: Date.now() });
    }
  
}

/**
   * Re-run a watched development plugin from disk.
   *
   * A manifest that now declares permissions outside the recorded ceiling stops
   * here: hot reload must never widen a permission set behind the gateway. The
   * plugin stays watched either way, so the edit that fixes a broken reload is
   * picked up like any other.
   */
export async function reloadDevPluginImpl(rtHost: RuntimeHost, pluginId: string): Promise<void> {
    const dev = rtHost.devPlugins.get(pluginId);
    if (!dev) return;
    const name = rtHost.loaded.get(pluginId)?.manifest.name ?? pluginId;
    rtHost.reloading.add(pluginId);
    try {
      const declaredAccess = readDeclaredAccess(dev.path);
      const declared = declaredAccess.permissions;
      const ceiling = new Set(dev.permissions);
      const added = declared.filter((permission) => !ceiling.has(permission));
      const widened = widenedFsScope(dev.fs, declaredAccess.fs);
      if (added.length || widened.length) {
        throw new Error(
          `PERMISSION_DENIED: manifest now requests ${[...added, ...widened].join(", ")}; reload it from the Plugins page to review`,
        );
      }
      // Grants follow the manifest downwards, never upwards: a permission the
      // author removed stops being available on the next reload.
      const manifest = await rtHost.loadFromPath(dev.path, declared, { development: true });
      rtHost.devPlugins.set(pluginId, {
        path: dev.path,
        permissions: dev.permissions,
        fs: dev.fs,
      });
      rtHost.services.audit?.({
        pluginId,
        api: "plugin.reload.success",
        ok: true,
        ts: Date.now(),
      });
      await rtHost.services.onPluginReloaded?.({ pluginId, name: manifest.name, ok: true });
    } catch (error) {
      const message = (error as Error).message;
      rtHost.services.audit?.({
        pluginId,
        api: "plugin.reload.error",
        ok: false,
        message,
        ts: Date.now(),
      });
      await rtHost.services.onPluginReloaded?.({ pluginId, name, ok: false, message });
    } finally {
      rtHost.reloading.delete(pluginId);
    }
  
}

/**
   * Watch a loaded development plugin so source edits reload it in place.
   *
   * The permission set recorded here is the ceiling for every later reload:
   * grants were approved against the manifest as it looked when the user chose
   * the folder, and no file edit may widen them.
   */
export function watchDevPluginImpl(rtHost: RuntimeHost, pluginId: string): void {
    const loaded = rtHost.loaded.get(pluginId);
    if (!loaded) return;
    rtHost.devPlugins.set(pluginId, {
      path: loaded.path,
      permissions: [...loaded.permissions],
      fs: loaded.fsPolicy,
    });
    rtHost.watcher.add(pluginId, loaded.path);
  
}

/**
   * Validate the manifest, start a dedicated host process and run `onLoad`
   * inside it. Contribution points arrive over RPC while `onLoad` runs; a
   * failure anywhere rolls the whole load back (spec 05 §7).
   */
export async function loadFromPathImpl(rtHost: RuntimeHost, pluginPath: string, grantedPermissions?: string[], options: { development?: boolean } = {}): Promise<PluginManifest> {
    const manifestPath = join(pluginPath, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new Error("PLUGIN_INVALID: manifest.json missing");
    }
    // Generated no-op `main.js` wrappers fail under package `"type":"module"`.
    repairImportedExtensionWrapper(pluginPath);
    const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
    const validated = validateManifest(raw);
    if (!validated.ok || !validated.manifest) {
      throw new Error(`PLUGIN_INVALID: ${validated.error}`);
    }
    const manifest = validated.manifest;
    await rtHost.unload(manifest.id);

    const mainPath = resolveInsidePlugin(pluginPath, manifest.main);
    if (!mainPath) {
      throw new Error("PLUGIN_INVALID: main entry must stay inside the plugin directory");
    }
    if (!existsSync(mainPath)) {
      throw new Error("PLUGIN_LOAD_FAILED: main entry missing");
    }

    // Legacy `fs.*.workspace` names resolve to the scoped form, so an install
    // recorded before scopes existed keeps working -- with the reduced reach
    // `resolveFsAccess` assigns it, not the whole workspace it used to get.
    const access = resolveFsAccess(manifest);
    const declared = new Set(access.permissions);
    // A grant list is the user's answer and it is final: re-adding everything
    // the manifest declares would quietly undo `plugins.revokePermissions` on
    // the next load. Only a load with no recorded answer falls back to the
    // declaration.
    const granted =
      grantedPermissions === undefined
        ? declared
        : new Set(
            resolveFsAccess({ permissions: grantedPermissions }).permissions.filter(
              (perm) => declared.has(perm),
            ),
          );

    if (
      manifest.id === PROMPT_ENHANCEMENT_PLUGIN_ID &&
      granted.has("composer.transform") &&
      (manifest.contributes?.composerTransforms?.length ?? 0) > 0 &&
      rtHost.services.getLegacyPromptEnhancementSettings
    ) {
      try {
        const legacy = await rtHost.services.getLegacyPromptEnhancementSettings();
        const migration = migrateLegacyPromptEnhancementSettings(
          rtHost.pluginDataDir(manifest.id),
          legacy,
        );
        if (migration.migrated.length > 0) {
          rtHost.services.audit?.({
            pluginId: manifest.id,
            api: "plugin.settings.migrate",
            ok: true,
            keys: migration.migrated,
            ts: Date.now(),
          });
        }
      } catch (error) {
        rtHost.services.audit?.({
          pluginId: manifest.id,
          api: "plugin.settings.migrate",
          ok: false,
          errorCode: (error as PluginApiError)?.code ?? "MIGRATION_FAILED",
          ts: Date.now(),
        });
      }
    }

    const entry =
      rtHost.services.hostEntry ??
      join(getModuleDirectory(import.meta.url), "plugin-host-process.js");
    const spawn = rtHost.services.spawnProcess ?? spawnUtilityProcess;
    const child = await spawn({ pluginId: manifest.id, entry, pluginPath });

    const loaded: LoadedPlugin = {
      manifest,
      runtimeId: randomUUID(),
      path: pluginPath,
      development: options.development ?? rtHost.devPlugins.has(manifest.id),
      permissions: granted,
      fsPolicy: access.policy,
      legacyFs: access.legacy,
      deletes: [],
      dropGrants: new Map(),
      agentSubscriptions: new Map(),
      child,
      pending: new Map(),
      nextCallId: 1,
      disposing: false,
    };
    rtHost.loaded.set(manifest.id, loaded);

    child.onMessage((message) => rtHost.handleChildMessage(loaded, message));
    child.onExit((code) => rtHost.handleChildExit(loaded, code));
    child.onLog?.((level, message) => {
      if (!message) return;
      rtHost.services.audit?.({
        pluginId: manifest.id,
        api: "plugin.stdio",
        level,
        message,
        ts: Date.now(),
      });
    });

    try {
      await rtHost.sendToChild(
        loaded,
        {
          t: "init",
          pluginId: manifest.id,
          pluginPath,
          main: manifest.main,
          manifest,
        },
        PLUGIN_LOAD_TIMEOUT_MS,
      );
    } catch (error) {
      await rtHost.unload(manifest.id);
      rtHost.services.audit?.({
        pluginId: manifest.id,
        api: "plugin.load.error",
        ok: false,
        errorCode: (error as PluginApiError).code ?? "PLUGIN_LOAD_FAILED",
        ts: Date.now(),
      });
      throw error;
    }

    rtHost.registerSkills(loaded);
    rtHost.registerAgentExtensions(loaded);
    rtHost.registerThemes(loaded);
    await rtHost.registerMcpServers(loaded);
    await rtHost.startServices(loaded);
    // After the child's `onLoad`, so the plugin's commands already exist: a
    // declared shortcut whose command was never registered is reported and
    // skipped rather than held against a command that cannot run.
    rtHost.registerDeclaredShortcuts(loaded);
    rtHost.services.audit?.({
      pluginId: manifest.id,
      api: "plugin.load.success",
      ok: true,
      ts: Date.now(),
    });
    return manifest;
  
}
