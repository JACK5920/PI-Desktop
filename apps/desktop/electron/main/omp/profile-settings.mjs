import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const FILE_NAME = "pi-desktop-managed.yml";
const THINKING_LEVELS = new Set(["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const WORKTREE_EXIT_POLICIES = new Set(["keep", "ask", "remove", "force"]);
const TOOL_INTERCEPTOR_POLICIES = new Set(["prompt", "allow"]);
const TOOL_INTERCEPTOR_RULE_KEYS = new Set([
  "tools", "message", "pattern", "question", "flags", "threshold", "suggestedTool", "whenPolicy",
]);
const TOOL_INTERCEPTOR_SCOPE_KEYS = new Set([
  "path", "paths", "pathPrefix", "pathPrefixes", "rules", "values", "items",
]);
const HEADER = "# PI Desktop managed OMP profile overlay. Edit from the PI settings UI.\n";

function normalizeThinkingLevel(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !THINKING_LEVELS.has(value)) {
    throw new Error("Unsupported OMP default thinking level");
  }
  return value;
}

function normalizeWorktreeOnExit(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !WORKTREE_EXIT_POLICIES.has(value)) {
    throw new Error("Unsupported OMP worktree exit policy");
  }
  return value;
}

function normalizeToolInterceptorEnabled(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "boolean") throw new Error("OMP tool interceptor enabled must be a boolean or null");
  return value;
}

function normalizeRuleText(value, field, { optional = false, maximum = 4_000 } = {}) {
  if (value === undefined && optional) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > maximum || value.includes("\0")) {
    throw new Error(`OMP tool interceptor rule has an invalid ${field}`);
  }
  return value;
}

function normalizeToolInterceptorRules(value) {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error("OMP tool interceptor rules must be an array of at most 100 rules or null");
  }
  let totalRules = 0;
  const normalizeRule = (raw, index, depth = 0) => {
    totalRules += 1;
    const fail = (field) => { throw new Error(`OMP tool interceptor rule ${index + 1} has an invalid ${field}`); };
    if (depth > 8 || totalRules > 500) fail("nesting or total rule count");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("shape");
    if (Object.keys(raw).some((key) => !TOOL_INTERCEPTOR_RULE_KEYS.has(key) && !TOOL_INTERCEPTOR_SCOPE_KEYS.has(key))) fail("unknown field");

    const normalized = {};
    for (const key of ["path", "pathPrefix"]) {
      if (raw[key] === undefined) continue;
      // OMP treats non-string YAML values as an unscoped entry. JSON null is
      // the only non-string value the settings UI can emit intentionally.
      if (raw[key] === null) continue;
      if (typeof raw[key] !== "string" || !raw[key].trim() || raw[key].length > 4_096 || raw[key].includes("\0")) fail(key);
      normalized[key] = raw[key];
    }
    for (const key of ["paths", "pathPrefixes"]) {
      if (raw[key] === undefined) continue;
      if (!Array.isArray(raw[key]) || raw[key].length > 64 || raw[key].some((path) =>
        typeof path !== "string" || !path.trim() || path.length > 4_096 || path.includes("\0"))) fail(key);
      normalized[key] = [...raw[key]];
    }

    const nestedKeys = ["rules", "values", "items"].filter((key) => raw[key] !== undefined);
    const hasPathScope = ["path", "pathPrefix"].some((key) => typeof normalized[key] === "string") ||
      ["paths", "pathPrefixes"].some((key) => Array.isArray(normalized[key]) && normalized[key].some((path) => typeof path === "string"));
    // OMP accepts path-scoped list containers only when they really have a
    // path scope; otherwise a wrapper can silently broaden a rule to every
    // project. Direct rule objects without a usable path remain unscoped.
    if (nestedKeys.length > 0 && !hasPathScope) fail("path scope");
    for (const key of nestedKeys) {
      if (!Array.isArray(raw[key]) || raw[key].length > 100) fail(key);
      normalized[key] = raw[key].map((child) => normalizeRule(child, index, depth + 1));
    }

    const hasDirectRule = Object.keys(raw).some((key) => TOOL_INTERCEPTOR_RULE_KEYS.has(key));
    if (!hasDirectRule) {
      if (nestedKeys.length === 0) fail("rule fields");
      return normalized;
    }

    const message = normalizeRuleText(raw.message, "message");
    const pattern = normalizeRuleText(raw.pattern, "pattern", { optional: true, maximum: 2_048 });
    const question = normalizeRuleText(raw.question, "question", { optional: true });
    if (pattern === undefined && question === undefined) fail("matcher");

    let tools;
    if (raw.tools !== undefined) {
      if (!Array.isArray(raw.tools) || raw.tools.length > 64 || raw.tools.some((tool) =>
        typeof tool !== "string" || !/^[a-zA-Z0-9_.:*+-]{1,128}$/.test(tool))) fail("tools");
      tools = [...raw.tools];
    }

    let flags;
    if (raw.flags !== undefined) {
      if (typeof raw.flags !== "string" || raw.flags.length > 8) fail("flags");
      try { new RegExp("", raw.flags); } catch { fail("flags"); }
      flags = raw.flags;
    }
    if (pattern !== undefined) {
      try { new RegExp(pattern, flags ?? ""); } catch { fail("pattern"); }
    }

    let threshold;
    if (raw.threshold !== undefined) {
      if (typeof raw.threshold !== "number" || !Number.isFinite(raw.threshold) || raw.threshold < 0 || raw.threshold > 1) fail("threshold");
      threshold = raw.threshold;
    }

    let suggestedTool;
    if (raw.suggestedTool !== undefined) {
      suggestedTool = normalizeRuleText(raw.suggestedTool, "suggestedTool", { maximum: 128 });
    }
    let whenPolicy;
    if (raw.whenPolicy !== undefined) {
      if (typeof raw.whenPolicy !== "string" || !TOOL_INTERCEPTOR_POLICIES.has(raw.whenPolicy)) fail("whenPolicy");
      whenPolicy = raw.whenPolicy;
    }

    return {
      ...normalized,
      ...(tools !== undefined ? { tools } : {}),
      message,
      ...(pattern !== undefined ? { pattern } : {}),
      ...(question !== undefined ? { question } : {}),
      ...(flags !== undefined ? { flags } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
      ...(suggestedTool !== undefined ? { suggestedTool } : {}),
      ...(whenPolicy !== undefined ? { whenPolicy } : {}),
    };
  };
  return value.map((rule, index) => normalizeRule(rule, index));
}

function profileConfigPath(profileDir) {
  return join(profileDir, FILE_NAME);
}

function documentFor(settings) {
  const lines = [HEADER.trimEnd()];
  if (settings.defaultThinkingLevel) lines.push(`defaultThinkingLevel: ${settings.defaultThinkingLevel}`);
  if (settings.worktreeOnExit) lines.push(`worktree:\n  onExit: ${settings.worktreeOnExit}`);
  if (settings.toolInterceptorEnabled !== null || settings.toolInterceptorRules !== null) {
    lines.push("toolInterceptor:");
    if (settings.toolInterceptorEnabled !== null) lines.push(`  enabled: ${settings.toolInterceptorEnabled}`);
    if (settings.toolInterceptorRules !== null) lines.push(`  rules: ${JSON.stringify(settings.toolInterceptorRules)}`);
  }
  return `${lines.join("\n")}\n`;
}

function parseOverlay(content) {
  if (content.length > 256 * 1024) throw new Error("The PI-managed OMP profile overlay is too large to edit safely");
  let defaultThinkingLevel = null;
  let worktreeOnExit = null;
  let toolInterceptorEnabled = null;
  let toolInterceptorRules = null;
  let seenThinkingLevel = false;
  let seenWorktree = false;
  let seenWorktreeOnExit = false;
  let seenToolInterceptor = false;
  let seenToolInterceptorEnabled = false;
  let seenToolInterceptorRules = false;
  let section = null;

  for (const row of content.split(/\r?\n/)) {
    const trimmed = row.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const thinking = /^defaultThinkingLevel:\s*([a-z]+)\s*$/.exec(row);
    if (thinking) {
      if (seenThinkingLevel) throw new Error("The PI-managed OMP profile overlay contains duplicate settings");
      seenThinkingLevel = true;
      section = null;
      defaultThinkingLevel = normalizeThinkingLevel(thinking[1]);
      continue;
    }

    if (/^worktree:\s*$/.test(row)) {
      if (seenWorktree) throw new Error("The PI-managed OMP profile overlay contains duplicate settings");
      seenWorktree = true;
      section = "worktree";
      continue;
    }

    if (/^toolInterceptor:\s*$/.test(row)) {
      if (seenToolInterceptor) throw new Error("The PI-managed OMP profile overlay contains duplicate settings");
      seenToolInterceptor = true;
      section = "toolInterceptor";
      continue;
    }

    const toolInterceptorEnabledValue = /^  enabled:\s*(true|false)\s*$/.exec(row);
    if (toolInterceptorEnabledValue && section === "toolInterceptor") {
      if (seenToolInterceptorEnabled) throw new Error("The PI-managed OMP profile overlay contains duplicate settings");
      seenToolInterceptorEnabled = true;
      toolInterceptorEnabled = toolInterceptorEnabledValue[1] === "true";
      continue;
    }

    const toolInterceptorRulesValue = /^  rules:\s*(.+)\s*$/.exec(row);
    if (toolInterceptorRulesValue && section === "toolInterceptor") {
      if (seenToolInterceptorRules) throw new Error("The PI-managed OMP profile overlay contains duplicate settings");
      seenToolInterceptorRules = true;
      let parsed;
      try { parsed = JSON.parse(toolInterceptorRulesValue[1]); }
      catch { throw new Error("The PI-managed OMP tool interceptor rules are malformed"); }
      toolInterceptorRules = normalizeToolInterceptorRules(parsed);
      continue;
    }

    const exitPolicy = /^  onExit:\s*([a-z]+)\s*$/.exec(row);
    if (exitPolicy && section === "worktree") {
      if (seenWorktreeOnExit) throw new Error("The PI-managed OMP profile overlay contains duplicate settings");
      seenWorktreeOnExit = true;
      worktreeOnExit = normalizeWorktreeOnExit(exitPolicy[1]);
      continue;
    }

    throw new Error("The PI-managed OMP profile overlay has an unknown or malformed setting");
  }

  return { defaultThinkingLevel, worktreeOnExit, toolInterceptorEnabled, toolInterceptorRules };
}

async function atomicWrite(path, content) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readOmpProfileSettings(profileDir) {
  await mkdir(profileDir, { recursive: true });
  const configPath = profileConfigPath(profileDir);
  let content;
  try {
    content = await readFile(configPath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    content = HEADER;
    await atomicWrite(configPath, content);
  }
  return { ...parseOverlay(content), configPath };
}

export async function writeOmpProfileSettings(profileDir, input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !["defaultThinkingLevel", "worktreeOnExit", "toolInterceptorEnabled", "toolInterceptorRules"].includes(key))) {
    throw new Error("OMP profile settings contain unsupported fields");
  }
  // Never overwrite a file the user may have edited manually into an
  // unsupported shape; report it for review instead of deleting unknown data.
  const current = await readOmpProfileSettings(profileDir);
  const defaultThinkingLevel = Object.hasOwn(input, "defaultThinkingLevel")
    ? normalizeThinkingLevel(input.defaultThinkingLevel)
    : current.defaultThinkingLevel;
  const worktreeOnExit = Object.hasOwn(input, "worktreeOnExit")
    ? normalizeWorktreeOnExit(input.worktreeOnExit)
    : current.worktreeOnExit;
  const toolInterceptorEnabled = Object.hasOwn(input, "toolInterceptorEnabled")
    ? normalizeToolInterceptorEnabled(input.toolInterceptorEnabled)
    : current.toolInterceptorEnabled;
  const toolInterceptorRules = Object.hasOwn(input, "toolInterceptorRules")
    ? normalizeToolInterceptorRules(input.toolInterceptorRules)
    : current.toolInterceptorRules;
  const configPath = profileConfigPath(profileDir);
  const document = documentFor({ defaultThinkingLevel, worktreeOnExit, toolInterceptorEnabled, toolInterceptorRules });
  if (Buffer.byteLength(document, "utf8") > 256 * 1024) throw new Error("OMP tool interceptor settings exceed the managed profile size limit");
  await atomicWrite(configPath, document);
  return { defaultThinkingLevel, worktreeOnExit, toolInterceptorEnabled, toolInterceptorRules, configPath };
}

export function ompProfileConfigPath(profileDir) {
  return profileConfigPath(profileDir);
}
