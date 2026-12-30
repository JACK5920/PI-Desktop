import { pluginNetFetch, parseFetchRedirect } from "./plugin-net-fetch";
import { parseAllowedExternalUrl } from "./safe-open-external";
import { apiError, netFetchAuditEntry } from "./plugin-runtime-support";
import type { LoadedPlugin, PluginApiError } from "./plugin-runtime-support";
import type { RuntimeInternals } from "./plugin-runtime-internal";

type Host = Pick<RuntimeInternals,
  | "assertEgress"
  | "assertPermission"
  | "browserSessionId"
  | "busPublish"
  | "busSubscribe"
  | "busUnsubscribe"
  | "refuseAudio"
  | "services"
>;

export function systemHostApi(this: Host, loaded: LoadedPlugin, browserContext?: { sessionId: string; tabId: string }) {
  const pluginId = loaded.manifest.id;
  return {
    clipboard: {
      readText: async () => {
        this.assertPermission(loaded, "clipboard.read");
        const text = await this.services.readClipboard();
        this.services.audit?.({
          pluginId,
          api: "clipboard.readText",
          ok: true,
          ts: Date.now(),
        });
        return text;
      },
      writeText: async (text: string) => {
        this.assertPermission(loaded, "clipboard.write");
        await this.services.writeClipboard(text);
        this.services.audit?.({
          pluginId,
          api: "clipboard.writeText",
          ok: true,
          ts: Date.now(),
        });
      },
      getHistory: async () => {
        this.assertPermission(loaded, "clipboard.read");
        try {
          const history = await this.services.readClipboardHistory();
          this.services.audit?.({
            pluginId,
            api: "clipboard.getHistory",
            ok: true,
            entryCount: history.length,
            ts: Date.now(),
          });
          return history;
        } catch (error) {
          this.services.audit?.({
            pluginId,
            api: "clipboard.getHistory",
            ok: false,
            errorCode: (error as PluginApiError).code ?? "INTERNAL",
            ts: Date.now(),
          });
          throw error;
        }
      },
    },
    shell: {
      openExternal: async (url: string) => {
        this.assertPermission(loaded, "shell.openExternal");
        const allowed = parseAllowedExternalUrl(url);
        if (!allowed) {
          throw apiError("INVALID_ARGUMENT", "only http(s)/mailto URLs allowed");
        }
        await this.services.openExternal(allowed);
        this.services.audit?.({
          pluginId,
          api: "shell.openExternal",
          ok: true,
          ts: Date.now(),
          url,
        });
      },
    },
    /**
     * Background audio is declared, gated, and not implemented: the host has
     * no device backend yet, so every call runs the permission gate and then
     * answers with a coded `UNSUPPORTED`. That is the contract a plugin can
     * branch on — without it a call would fail as a bare `TypeError` with no
     * `code` at all, and nothing would reach the audit log.
     */
    audio: {
      getInputDevices: async () => this.refuseAudio(loaded, "audio.getInputDevices"),
      openInput: async () => this.refuseAudio(loaded, "audio.openInput"),
      closeInput: async () => this.refuseAudio(loaded, "audio.closeInput"),
      getCaptureState: async () => this.refuseAudio(loaded, "audio.getCaptureState"),
      onInputFrame: async () => this.refuseAudio(loaded, "audio.onInputFrame"),
      offInputFrame: async () => this.refuseAudio(loaded, "audio.offInputFrame"),
      openOutput: async () => this.refuseAudio(loaded, "audio.openOutput"),
      writeOutput: async () => this.refuseAudio(loaded, "audio.writeOutput"),
      stopOutput: async () => this.refuseAudio(loaded, "audio.stopOutput"),
      closeOutput: async () => this.refuseAudio(loaded, "audio.closeOutput"),
    },
    net: {
      getCapabilities: async () => ({ fetchRedirectModes: ["follow", "error", "manual"] }),
      fetch: async (input: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        timeoutMs?: number;
        redirect?: unknown;
      }) => {
        this.assertPermission(loaded, "net.fetch");
        const redirect = parseFetchRedirect(input.redirect);
        try {
          const { url, result } = await pluginNetFetch(
            { ...input, redirect },
            (url) => this.assertEgress(loaded, url, "net.fetch"),
            this.services.fetch,
          );
          this.services.audit?.(netFetchAuditEntry(pluginId, url, result.status, result.headers));
          return result;
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "REDIRECT_DISALLOWED") {
            this.services.audit?.({ pluginId, api: "net.fetch", ok: false,
              errorCode: error.code, ts: Date.now() });
          }
          throw error;
        }
      },
    },
    bus: {
      publish: async (topic: string, payload?: unknown) => this.busPublish(loaded, topic, payload),
      subscribe: async (pattern: string) => this.busSubscribe(loaded, pattern),
      unsubscribe: async (subscriptionId: string) =>
        this.busUnsubscribe(loaded, subscriptionId),
    },
    browser: {
      reveal: async () => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        await this.services.browser.reveal(this.browserSessionId(pluginId));
        this.services.audit?.({
          pluginId,
          api: "browser.reveal",
          ok: true,
          ts: Date.now(),
        });
      },
      navigate: async (input: { url?: string; path?: string } = {}) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        const result = await this.services.browser.navigate(
          input,
          browserContext?.sessionId ?? this.browserSessionId(pluginId),
          browserContext?.tabId,
        );
        this.services.audit?.({
          pluginId,
          api: "browser.navigate",
          ok: true,
          ts: Date.now(),
        });
        return result;
      },
      action: (input: "back" | "forward" | "reload" | "stop" | { action?: string }) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        const action = typeof input === "string" ? input : String(input?.action ?? "");
        if (
          action === "back" ||
          action === "forward" ||
          action === "reload" ||
          action === "stop"
        ) {
          this.services.browser.action(action, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        }
      },
      setBounds: (hole: unknown) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        return this.services.browser.setBounds(pluginId, hole);
      },
      setVisible: (input: boolean | { visible?: boolean }) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        const visible = typeof input === "boolean" ? input : input?.visible === true;
        this.services.browser.setVisible(pluginId, visible);
      },
      getState: () => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        return this.services.browser.getState(this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
      },
      openExternal: () => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        this.services.browser.openExternal(this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        this.services.audit?.({
          pluginId,
          api: "browser.openExternal",
          ok: true,
          ts: Date.now(),
        });
      },
      snapshot: async () => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        return this.services.browser.snapshot(this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
      },
      screenshot: async (input?: { fullPage?: boolean }) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        return this.services.browser.screenshot(
          input,
          this.browserSessionId(pluginId) ?? browserContext?.sessionId,
          browserContext?.tabId,
        );
      },
      click: async (input: string | { uid?: string }) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        const uid = typeof input === "string" ? input : String(input?.uid ?? "");
        await this.services.browser.click(uid, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
      },
      fill: async (
        input: string | { uid?: string; text?: string },
        textArg?: string,
      ) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        const uid = typeof input === "string" ? input : String(input?.uid ?? "");
        const text = typeof input === "string" ? String(textArg ?? "") : String(input?.text ?? "");
        await this.services.browser.fill(uid, text, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
      },
      evaluate: async (input: string | { expression?: string }) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        const expression = typeof input === "string" ? input : String(input?.expression ?? "");
        this.services.audit?.({
          pluginId,
          api: "browser.evaluate",
          ok: true,
          ts: Date.now(),
        });
        return this.services.browser.evaluate(expression, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
      },
      console: (input?: number | { limit?: number }) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        const limit = typeof input === "number" ? input : input?.limit;
        return this.services.browser.console(limit, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
      },
      cdp: async (
        input: string | { method?: string; params?: unknown },
        paramsArg?: unknown,
      ) => {
        this.assertPermission(loaded, "browser.cdp");
        if (!this.services.browser) {
          throw apiError("UNAVAILABLE", "browser host missing");
        }
        const method = typeof input === "string" ? input : String(input?.method ?? "");
        const params = typeof input === "string" ? paramsArg : input?.params;
        this.services.audit?.({
          pluginId,
          api: "browser.cdp",
          ok: true,
          ts: Date.now(),
          method,
        });
        return this.services.browser.cdp(method, params, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
      },
    },
  };
}
