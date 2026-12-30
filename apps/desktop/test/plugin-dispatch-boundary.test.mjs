import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

test("dispatch routes allowed calls, audits unknown APIs and checks permission before effects", async () => {
  const events = [];
  const runtime = new PluginRuntime({
    getLocale: () => "zh-CN",
    setThemePreference: async theme => events.push(theme),
    audit: event => events.push(event.errorCode),
  });
  const loaded = { manifest: { id: "test.plugin" }, permissions: new Set() };
  const call = (api, ...args) => runtime.dispatchHostCall(loaded, api, args);
  assert.equal(await call("app.getLocale"), "zh-CN");
  await assert.rejects(call("app.notAnApi"), { code: "UNSUPPORTED" });
  assert.deepEqual(events, ["UNSUPPORTED"]);
  await assert.rejects(call("app.setTheme", "dark"), { code: "PERMISSION_DENIED" });
  assert.ok(!events.includes("dark"));
  loaded.permissions.add("ui.theme");
  await call("app.setTheme", "dark");
  assert.equal(events.filter(x => x === "dark").length, 1);
});

test("the command registry stays shared across plugin dispatches and enforces ownership", async () => {
  const runtime = new PluginRuntime();
  const call = (id, method, value) => runtime.dispatchHostCall({ manifest: { id } }, method, [value]);
  await call("one", "commands.register", { id: "shared" });
  await assert.rejects(call("two", "commands.unregister", "shared"), { code: "PERMISSION_DENIED" });
  await assert.rejects(call("two", "commands.register", { id: "shared" }), { code: "CONFLICT" });
  await call("one", "commands.unregister", "shared");
  await call("two", "commands.register", { id: "shared" });
});
