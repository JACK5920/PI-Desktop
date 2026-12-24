import { describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import type { BrowserState } from "@pi-desktop/shared";
import type { BrowserPane } from "./browser-view.js";
import { BrowserHost } from "./browser-host.js";

describe("BrowserHost console", () => {
  it("waits for CDP initialization before returning the first console read", async () => {
    let listener:
      | ((event: unknown, method: string, params: unknown) => void)
      | undefined;
    let releaseConsoleEnable!: () => void;
    const consoleEnable = new Promise<void>((resolve) => {
      releaseConsoleEnable = resolve;
    });
    const sendCommand = vi.fn(async (method: string) => {
      if (method === "Console.enable") {
        listener?.({}, "Console.messageAdded", {
          message: { level: "log", text: "ready before the read returns" },
        });
        await consoleEnable;
      }
      return {};
    });
    const wc = {
      id: 42,
      isDestroyed: () => false,
      debugger: {
        isAttached: () => true,
        attach: vi.fn(),
        detach: vi.fn(),
        on: vi.fn((_name: string, next: typeof listener) => { listener = next; }),
        off: vi.fn(),
        sendCommand,
      },
    } as unknown as WebContents;
    const state: BrowserState = {
      url: "https://example.test/",
      title: "Example",
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
    };
    const pane = {
      setWindow: vi.fn(),
      getWebContents: () => wc,
      getState: () => state,
      navigateAndWait: vi.fn(async () => state),
    } as unknown as BrowserPane;
    const host = new BrowserHost({
      createPane: () => pane,
      isPluginLoaded: () => true,
      getFileRoots: async () => [],
      onState: vi.fn(),
    });

    await host.navigate({ url: state.url }, "session-1");
    let settled = false;
    const resultPromise = host.console(undefined, "session-1").then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseConsoleEnable();
    await expect(resultPromise).resolves.toEqual({
      messages: [{ type: "log", text: "ready before the read returns", timestamp: expect.any(Number) }],
    });
  });
});
