import { describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import { BrowserCdp } from "./browser-cdp.js";

describe("BrowserCdp console collection", () => {
  it("uses Console.messageAdded without enabling Runtime and preserves repeated identical lines", async () => {
    let listener:
      | ((event: unknown, method: string, params: unknown) => void)
      | undefined;
    const sendCommand = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({}));
    const wc = {
      id: 7,
      isDestroyed: () => false,
      getURL: () => "https://example.test/",
      getTitle: () => "Example",
      debugger: {
        isAttached: () => true,
        attach: vi.fn(),
        detach: vi.fn(),
        on: vi.fn((_name: string, next: typeof listener) => {
          listener = next;
        }),
        off: vi.fn(),
        sendCommand,
      },
    } as unknown as WebContents;

    const cdp = new BrowserCdp();
    await cdp.attach(wc);
    expect(listener).toBeDefined();

    listener?.({}, "Console.messageAdded", {
      message: { level: "log", text: "same line" },
    });
    listener?.({}, "Console.messageAdded", {
      message: { level: "log", text: "same line" },
    });

    expect(cdp.console()).toHaveLength(2);
    expect(cdp.console().map((message) => message.text)).toEqual(["same line", "same line"]);
    expect(sendCommand.mock.calls.map(([method]) => method)).not.toContain("Runtime.enable");
    expect(sendCommand.mock.calls.map(([method]) => method)).toContain("Console.enable");
  });

  it("makes concurrent operations wait for the same attach initialization", async () => {
    let releaseConsoleEnable!: () => void;
    const consoleEnable = new Promise<void>((resolve) => {
      releaseConsoleEnable = resolve;
    });
    const sendCommand = vi.fn(async (method: string) => {
      if (method === "Console.enable") await consoleEnable;
      return {};
    });
    const wc = {
      id: 8,
      isDestroyed: () => false,
      debugger: {
        isAttached: () => true,
        attach: vi.fn(),
        detach: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        sendCommand,
      },
    } as unknown as WebContents;
    const cdp = new BrowserCdp();

    const first = cdp.attach(wc);
    await Promise.resolve();
    expect(sendCommand.mock.calls.map(([method]) => method)).toEqual(["Console.enable"]);

    let secondSettled = false;
    const second = cdp.attach(wc).then(() => { secondSettled = true; });
    await Promise.resolve();
    expect(secondSettled).toBe(false);

    releaseConsoleEnable();
    await Promise.all([first, second]);
    expect(sendCommand.mock.calls.map(([method]) => method)).toEqual([
      "Console.enable",
      "Page.enable",
      "DOM.enable",
      "Accessibility.enable",
      "Emulation.setFocusEmulationEnabled",
    ]);
  });

  it("detaches and removes its listener when attach initialization fails", async () => {
    let listener:
      | ((event: unknown, method: string, params: unknown) => void)
      | undefined;
    const sendCommand = vi.fn()
      .mockRejectedValueOnce(new Error("attach initialization failed"))
      .mockResolvedValue({});
    const off = vi.fn();
    const detach = vi.fn();
    const wc = {
      id: 9,
      isDestroyed: () => false,
      debugger: {
        isAttached: () => true,
        attach: vi.fn(),
        detach,
        on: vi.fn((_name: string, next: typeof listener) => { listener = next; }),
        off,
        sendCommand,
      },
    } as unknown as WebContents;
    const cdp = new BrowserCdp();

    await expect(cdp.attach(wc)).rejects.toThrow("attach initialization failed");
    expect(off).toHaveBeenCalledWith("message", listener);
    expect(detach).toHaveBeenCalledOnce();

    await cdp.attach(wc);
    expect(sendCommand).toHaveBeenCalledTimes(6);
  });
});
