#!/usr/bin/env node
/**
 * Release artifact checks: the packaged renderer page must carry the tightened
 * CSP, and the version plus the three Pi patches must agree with the release.
 *
 * Usage:
 *   node scripts/check-release-artifacts.mjs
 *   node scripts/check-release-artifacts.mjs --html <path> --expect-version 0.23.3
 *   node scripts/check-release-artifacts.mjs --template apps/desktop/index.html
 *
 * The production check fails closed: a missing file, a missing CSP meta tag,
 * `'unsafe-eval'` in script-src, or a connect-src other than `'self'` is a
 * failure. The development template is checked separately because it is
 * expected to keep the loose development policy (Vite HMR needs eval).
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    root: process.cwd(),
    html: null,
    template: null,
    expectVersion: null,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--root") {
      options.root = resolve(args[index + 1] ?? "");
      index += 1;
    } else if (arg === "--html") {
      options.html = resolve(args[index + 1] ?? "");
      index += 1;
    } else if (arg === "--asar") {
      if (!args[index + 1]) throw new Error("Expected path after --asar");
      options.asar = resolve(args[++index]);
    } else if (arg === "--template") {
      options.template = resolve(args[index + 1] ?? "");
      index += 1;
    } else if (arg === "--expect-version") {
      options.expectVersion = args[index + 1] ?? null;
      index += 1;
    }
  }
  return options;
}

export function extractCsp(html) {
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    if (!/http-equiv\s*=\s*["']Content-Security-Policy["']/i.test(tag)) continue;
    const content = /content\s*=\s*"([^"]*)"/i.exec(tag);
    if (content) return content[1];
  }
  return null;
}

export function parseCsp(csp) {
  const directives = new Map();
  for (const part of csp.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [name, ...values] = trimmed.split(/\s+/);
    // Chromium applies the first occurrence of a directive.
    if (!directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), values.join(" "));
  }
  return directives;
}

export function productionCspFailures(csp) {
  if (!csp) return ["no Content-Security-Policy meta tag found"];
  const directives = parseCsp(csp);
  const failures = [];
  const defaultSrc = directives.get("default-src");
  if (!defaultSrc || !defaultSrc.split(/\s+/).includes("'self'")) {
    failures.push("default-src must include 'self'");
  }
  const scriptSrc = directives.get("script-src");
  if (!scriptSrc) {
    failures.push("script-src directive is missing");
  } else {
    const sources = scriptSrc.split(/\s+/);
    if (sources.includes("'unsafe-eval'")) {
      failures.push("script-src must not allow 'unsafe-eval' in production");
    }
    if (sources.includes("*")) {
      failures.push("script-src must not allow a wildcard source");
    }
  }
  const connectSrc = directives.get("connect-src");
  if (!connectSrc) {
    failures.push("connect-src directive is missing");
  } else if (connectSrc.trim() !== "'self'") {
    failures.push(
      "connect-src must be exactly 'self' in production, got: " + connectSrc.trim(),
    );
  }
  return failures;
}

export function templateCspFailures(csp) {
  if (!csp) return ["no Content-Security-Policy meta tag found"];
  const directives = parseCsp(csp);
  const failures = [];
  const scriptSrc = directives.get("script-src") ?? "";
  if (!scriptSrc.split(/\s+/).includes("'unsafe-eval'")) {
    failures.push("development template is expected to keep 'unsafe-eval'");
  }
  const connectSrc = directives.get("connect-src") ?? "";
  if (!/localhost/.test(connectSrc)) {
    failures.push("development template is expected to allow localhost connections");
  }
  return failures;
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function readCargoWorkspaceVersion(cargoToml) {
  const section = /\[workspace\.package\]([\s\S]*?)(?:\n\[|$)/.exec(cargoToml);
  if (!section) return null;
  const match = /^\s*version\s*=\s*"([^"]+)"/m.exec(section[1]);
  return match ? match[1] : null;
}

function parsePatchedDependencies(yamlText) {
  const lines = yamlText.split("\n");
  const patches = [];
  let inSection = false;
  for (const line of lines) {
    if (/^patchedDependencies:\s*$/.test(line)) {
      inSection = true;
      continue;
    }
    if (!inSection) continue;
    if (/^\S/.test(line)) {
      inSection = false;
      continue;
    }
    const match = /^\s+'?([^':\s]+)'?:\s*(\S+)\s*$/.exec(line);
    if (match) patches.push({ name: match[1], path: match[2] });
  }
  return patches;
}

function versionFailures(root, expectVersion) {
  const failures = [];
  let rootVersion = null;
  let desktopVersion = null;
  try {
    rootVersion = readJson(join(root, "package.json")).version ?? null;
  } catch {
    failures.push("package.json is missing or unreadable");
  }
  try {
    desktopVersion = readJson(join(root, "apps", "desktop", "package.json")).version ?? null;
  } catch {
    failures.push("apps/desktop/package.json is missing or unreadable");
  }
  let cargoVersion = null;
  try {
    cargoVersion = readCargoWorkspaceVersion(
      readFileSync(join(root, "Cargo.toml"), "utf8"),
    );
  } catch {
    failures.push("Cargo.toml is missing or unreadable");
  }
  if (![rootVersion, desktopVersion, cargoVersion].every(v => typeof v === "string" && v.trim())) {
    failures.push("missing release version");
  }
  if (rootVersion && desktopVersion && rootVersion !== desktopVersion) {
    failures.push(
      "version mismatch: package.json=" + rootVersion + " apps/desktop/package.json=" + desktopVersion,
    );
  }
  if (rootVersion && cargoVersion && rootVersion !== cargoVersion) {
    failures.push(
      "version mismatch: package.json=" + rootVersion + " Cargo.toml=" + cargoVersion,
    );
  }
  if (expectVersion && rootVersion && rootVersion !== expectVersion) {
    failures.push(
      "expected release version " + expectVersion + " but package.json is " + rootVersion,
    );
  }
  return { failures, versions: { rootVersion, desktopVersion, cargoVersion } };
}

function patchFailures(root) {
  const failures = [];
  let yamlText;
  try {
    yamlText = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  } catch {
    return { failures: ["pnpm-workspace.yaml is missing or unreadable"], patches: [] };
  }
  const patches = parsePatchedDependencies(yamlText);
  if (patches.length === 0) {
    failures.push("no patchedDependencies entries found in pnpm-workspace.yaml");
  }
  for (const patch of patches) {
    if (!existsSync(join(root, patch.path))) {
      failures.push("patch file is missing: " + patch.path + " (for " + patch.name + ")");
    }
  }
  return { failures, patches };
}

function checkProductionHtml(htmlPath) {
  if (!existsSync(htmlPath)) {
    return [
      "renderer HTML not found at " + htmlPath + "; build the desktop renderer first (pnpm --filter @pi-desktop/desktop build)",
    ];
  }
  return productionCspFailures(extractCsp(readFileSync(htmlPath, "utf8")));
}

function checkTemplateHtml(htmlPath) {
  if (!existsSync(htmlPath)) {
    return ["development template not found at " + htmlPath];
  }
  return templateCspFailures(extractCsp(readFileSync(htmlPath, "utf8")));
}

// Read the archive with the same locked ASAR implementation as electron-builder.
export function releaseAsar() {
  const desktop = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
  const builder = createRequire(desktop.resolve("electron-builder"));
  return createRequire(builder.resolve("app-builder-lib"))("@electron/asar");
}

function archiveFailures(path, version) {
  try {
    const asar = releaseAsar();
    const read = name => asar.extractFile(path, name).toString("utf8");
    const packaged = JSON.parse(read("package.json"));
    const errors = productionCspFailures(extractCsp(read(join("out", "renderer", "index.html"))));
    if (packaged.version !== version) errors.push("packaged version mismatch: " + packaged.version);
    return errors;
  } catch (error) {
    return ["cannot verify " + path + ": " + error.message];
  }
}

function main() {
  const options = parseArgs();
  const failures = [];
  const htmlPath = options.html ?? join(options.root, "apps", "desktop", "out", "renderer", "index.html");

  if (options.template) {
    const templateFailures = checkTemplateHtml(options.template);
    if (templateFailures.length > 0) {
      failures.push(...templateFailures.map((message) => "development template: " + message));
    }
    if (failures.length > 0) {
      console.error("Release artifact check failed");
      for (const failure of failures) console.error("  " + failure);
      process.exitCode = 1;
      return;
    }
    console.log("Release artifact check passed (development template)");
    return;
  }

  failures.push(...checkProductionHtml(htmlPath).map((message) => "renderer CSP: " + message));

  const version = versionFailures(options.root, options.expectVersion);
  failures.push(...version.failures);
  if (options.asar) {
    failures.push(...archiveFailures(options.asar, version.versions.rootVersion).map(e => "ASAR: " + e));
  }

  const patch = patchFailures(options.root);
  failures.push(...patch.failures);

  if (failures.length > 0) {
    console.error("Release artifact check failed");
    for (const failure of failures) console.error("  " + failure);
    process.exitCode = 1;
    return;
  }
  console.log("Release artifact check passed");
  console.log("  Renderer HTML: " + htmlPath);
  console.log(
    "  Version: " + version.versions.rootVersion + " (package.json, desktop, Cargo workspace)",
  );
  console.log("  Pi patches: " + patch.patches.length + " mapped and present");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
