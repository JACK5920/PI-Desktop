import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readOmpProfileSettings, writeOmpProfileSettings } from "../electron/main/omp/profile-settings.mjs";

test("OMP profile defaults use a separate app-owned native config overlay and preserve the OMP default when cleared", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-profile-settings-"));
  try {
    const empty = await readOmpProfileSettings(root);
    assert.equal(empty.defaultThinkingLevel, null);
    assert.match(await readFile(empty.configPath, "utf8"), /PI Desktop managed OMP profile overlay/);

    const saved = await writeOmpProfileSettings(root, { defaultThinkingLevel: "xhigh" });
    assert.equal(saved.defaultThinkingLevel, "xhigh");
    assert.equal(await readFile(saved.configPath, "utf8"), "# PI Desktop managed OMP profile overlay. Edit from the PI settings UI.\ndefaultThinkingLevel: xhigh\n");
    assert.equal((await readOmpProfileSettings(root)).defaultThinkingLevel, "xhigh");

    await writeOmpProfileSettings(root, { defaultThinkingLevel: null });
    assert.equal((await readOmpProfileSettings(root)).defaultThinkingLevel, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OMP worktree exit policy round-trips all native choices without replacing other profile defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-profile-worktree-"));
  try {
    await writeOmpProfileSettings(root, { defaultThinkingLevel: "high" });
    for (const policy of ["keep", "ask", "remove", "force"]) {
      const saved = await writeOmpProfileSettings(root, { worktreeOnExit: policy });
      assert.equal(saved.worktreeOnExit, policy);
      assert.equal(saved.defaultThinkingLevel, "high");
      assert.equal((await readOmpProfileSettings(root)).worktreeOnExit, policy);
      assert.match(await readFile(saved.configPath, "utf8"), new RegExp(`\\s+onExit: ${policy}\\n`));
    }
    const cleared = await writeOmpProfileSettings(root, { worktreeOnExit: null });
    assert.equal(cleared.worktreeOnExit, null);
    assert.equal(cleared.defaultThinkingLevel, "high");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OMP profile settings reject secret-like, unknown, and malformed data without overwriting it", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-profile-invalid-"));
  try {
    await assert.rejects(writeOmpProfileSettings(root, { defaultThinkingLevel: "../../secrets" }), /thinking level/);
    await assert.rejects(writeOmpProfileSettings(root, { apiKey: "secret" }), /unsupported fields/);
    const first = await readOmpProfileSettings(root);
    await writeFile(first.configPath, "apiKey: secret\n", "utf8");
    await assert.rejects(writeOmpProfileSettings(root, { defaultThinkingLevel: "high" }), /unknown or malformed/);
    assert.equal(await readFile(first.configPath, "utf8"), "apiKey: secret\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OMP tool interceptor rules are validated and round-trip through the managed overlay", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-profile-tool-interceptor-"));
  try {
    const empty = await readOmpProfileSettings(root);
    assert.equal(empty.toolInterceptorEnabled, null);
    assert.equal(empty.toolInterceptorRules, null);

    const rules = [{
      tools: ["bash", "mcp__deploy_*"],
      pattern: "\\bdeploy\\b",
      question: "Does this deploy to production without a change request?",
      message: "Include the change request before deploying.",
      flags: "i",
      threshold: 0.82,
      suggestedTool: "read",
      whenPolicy: "prompt",
    }];
    const scopedRules = [{
      path: "C:/projects/client-a",
      rules: [{ tools: ["bash"], pattern: "deploy", message: "Review this deployment." }],
    }];
    const saved = await writeOmpProfileSettings(root, {
      toolInterceptorEnabled: true,
      toolInterceptorRules: [...rules, ...scopedRules],
    });
    assert.equal(saved.toolInterceptorEnabled, true);
    assert.deepEqual(saved.toolInterceptorRules, [...rules, ...scopedRules]);
    assert.deepEqual((await readOmpProfileSettings(root)).toolInterceptorRules, [...rules, ...scopedRules]);
    const config = await readFile(saved.configPath, "utf8");
    assert.match(config, /toolInterceptor:\n  enabled: true\n  rules: \[/);
    assert.match(config, /client-a/);

    const cleared = await writeOmpProfileSettings(root, {
      toolInterceptorEnabled: null,
      toolInterceptorRules: null,
    });
    assert.equal(cleared.toolInterceptorEnabled, null);
    assert.equal(cleared.toolInterceptorRules, null);
    assert.doesNotMatch(await readFile(cleared.configPath, "utf8"), /toolInterceptor:/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid OMP tool interceptor rules fail closed without overwriting the managed profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "omp-profile-tool-interceptor-invalid-"));
  try {
    const profile = await readOmpProfileSettings(root);
    const original = await readFile(profile.configPath, "utf8");
    const invalid = [
      [{ message: "missing matcher" }],
      [{ message: "bad regex", pattern: "[" }],
      [{ message: "bad flags", pattern: "deploy", flags: "ii" }],
      [{ message: "bad threshold", question: "Check this", threshold: 1.01 }],
      [{ message: "unknown field", pattern: "deploy", arbitrary: "value" }],
      [{ message: "missing message", pattern: "deploy", message: " " }],
      [{ message: "bad tools", pattern: "deploy", tools: ["bash", ""] }],
      [{ rules: [{ tools: ["bash"], pattern: "deploy", message: "Unscoped wrapper" }] }],
      [{ paths: [null], rules: [{ tools: ["bash"], pattern: "deploy", message: "Invalid path list" }] }],
    ];
    for (const toolInterceptorRules of invalid) {
      await assert.rejects(
        writeOmpProfileSettings(root, { toolInterceptorRules }),
        /tool interceptor/i,
      );
      assert.equal(await readFile(profile.configPath, "utf8"), original);
    }
    await assert.rejects(writeOmpProfileSettings(root, { toolInterceptorEnabled: "yes" }), /tool interceptor/i);
    await assert.rejects(writeOmpProfileSettings(root, { toolInterceptorRules: "not-an-array" }), /tool interceptor/i);
    assert.equal(await readFile(profile.configPath, "utf8"), original);

    const unscopedNullPath = await writeOmpProfileSettings(root, {
      toolInterceptorRules: [{ path: null, tools: ["bash"], pattern: "deploy", message: "A direct rule remains global." }],
    });
    assert.deepEqual(unscopedNullPath.toolInterceptorRules, [{ tools: ["bash"], pattern: "deploy", message: "A direct rule remains global." }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
