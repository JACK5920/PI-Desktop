import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-release-artifacts.mjs", import.meta.url));

const PRODUCTION_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' blob: plugin-renderer:; style-src 'self' 'unsafe-inline' plugin-renderer:; img-src 'self' data: blob: https: plugin-asset: plugin-renderer:; font-src 'self' data: plugin-asset:; media-src 'self' data: blob: https:; connect-src 'self'; frame-src pi-genui:;";
const TEMPLATE_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: plugin-renderer:; style-src 'self' 'unsafe-inline' plugin-renderer:; img-src 'self' data: blob: https: plugin-asset: plugin-renderer:; font-src 'self' data: plugin-asset:; media-src 'self' data: blob: https:; connect-src 'self' ws://localhost:* http://localhost:* ws://127.0.0.1:* http://127.0.0.1:* plugin-renderer:; frame-src pi-genui:;";

function htmlWithCsp(csp) {
  return (
    '<!doctype html><html><head><meta charset="UTF-8" />' +
    (csp === null
      ? ""
      : '<meta http-equiv="Content-Security-Policy" content="' + csp + '" />') +
    '<title>t</title></head><body></body></html>\n'
  );
}

function makeRoot({ version = "1.2.3", patchFile = true, rendererCsp = PRODUCTION_CSP } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "release-artifacts-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version }));
  mkdirSync(join(dir, "apps", "desktop"), { recursive: true });
  writeFileSync(
    join(dir, "apps", "desktop", "package.json"),
    JSON.stringify({ name: "x-desktop", version }),
  );
  writeFileSync(
    join(dir, "Cargo.toml"),
    '[workspace]\nmembers = []\n\n[workspace.package]\nedition = "2021"\nversion = "' + version + '"\n',
  );
  writeFileSync(
    join(dir, "pnpm-workspace.yaml"),
    "patchedDependencies:\n  '@earendil-works/pi-agent-core@1.5.2': patches/a.patch\n",
  );
  mkdirSync(join(dir, "patches"), { recursive: true });
  if (patchFile) writeFileSync(join(dir, "patches", "a.patch"), "diff\n");
  writeFileSync(join(dir, "renderer.html"), htmlWithCsp(rendererCsp));
  writeFileSync(join(dir, "template.html"), htmlWithCsp(TEMPLATE_CSP));
  return dir;
}

function runCheck(args) {
  try {
    const stdout = execFileSync("node", [script, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      code: error.status ?? 1,
      stdout: error.stdout?.toString() ?? "",
      stderr: error.stderr?.toString() ?? "",
    };
  }
}

function withRoot(options, fn) {
  const dir = makeRoot(options);
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("passes for a tightened renderer page, matching versions, and present patches", () => {
  withRoot({}, (dir) => {
    const result = runCheck(["--root", dir, "--html", join(dir, "renderer.html"), "--expect-version", "1.2.3"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Release artifact check passed/);
    assert.match(result.stdout, /Pi patches: 1 mapped and present/);
  });
});

test("fails when script-src keeps unsafe-eval", () => {
  withRoot({}, (dir) => {
    writeFileSync(join(dir, "renderer.html"), htmlWithCsp(TEMPLATE_CSP));
    const result = runCheck(["--root", dir, "--html", join(dir, "renderer.html")]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /script-src must not allow 'unsafe-eval' in production/);
    assert.match(result.stderr, /connect-src must be exactly 'self' in production/);
  });
});

test("fails when connect-src allows localhost", () => {
  withRoot({}, (dir) => {
    const csp = PRODUCTION_CSP.replace("connect-src 'self'", "connect-src 'self' ws://localhost:*");
    writeFileSync(join(dir, "renderer.html"), htmlWithCsp(csp));
    const result = runCheck(["--root", dir, "--html", join(dir, "renderer.html")]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /connect-src must be exactly 'self' in production/);
  });
});

test("fails when the CSP meta tag is missing", () => {
  withRoot({ rendererCsp: null }, (dir) => {
    const result = runCheck(["--root", dir, "--html", join(dir, "renderer.html")]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /no Content-Security-Policy meta tag found/);
  });
});

test("fails on a version mismatch", () => {
  withRoot({}, (dir) => {
    writeFileSync(join(dir, "Cargo.toml"), '[workspace.package]\nversion = "9.9.9"\n');
    const result = runCheck(["--root", dir, "--html", join(dir, "renderer.html")]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /version mismatch: package.json=1\.2\.3 Cargo\.toml=9\.9\.9/);
  });
});

test("fails when a mapped patch file is missing", () => {
  withRoot({ patchFile: false }, (dir) => {
    const result = runCheck(["--root", dir, "--html", join(dir, "renderer.html")]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /patch file is missing: patches\/a\.patch/);
  });
});

test("fails when the renderer page is missing instead of passing silently", () => {
  withRoot({}, (dir) => {
    const result = runCheck(["--root", dir, "--html", join(dir, "does-not-exist.html")]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /renderer HTML not found/);
  });
});

test("validates the development template separately from production", () => {
  withRoot({}, (dir) => {
    const ok = runCheck(["--template", join(dir, "template.html")]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /development template/);
    const bad = runCheck(["--template", join(dir, "renderer.html")]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /development template is expected to keep 'unsafe-eval'/);
  });
});

test("validate the packaged ASAR rather than trusting unpacked build inputs", async () => {
  const { releaseAsar } = await import("./check-release-artifacts.mjs");
  const root = makeRoot();
  try {
    const source = join(root, "package");
    const renderer = join(source, "out", "renderer");
    mkdirSync(renderer, { recursive: true });
    for (const [label, version, csp, exit] of [
      ["good", "1.2.3", PRODUCTION_CSP, 0],
      ["dev", "1.2.3", TEMPLATE_CSP, 1],
      ["wrong", "1.2.4", PRODUCTION_CSP, 1],
      ["missing", "1.2.3", null, 1],
    ]) {
      const archive = join(root, label + ".asar");
      writeFileSync(join(source, "package.json"), JSON.stringify({ version }));
      writeFileSync(join(renderer, "index.html"), htmlWithCsp(csp));
      await releaseAsar().createPackage(source, archive);
      const result = runCheck(["--root", root, "--html", join(root, "renderer.html"), "--asar", archive]);
      assert.equal(result.code, exit, label + result.stderr);
    }
    assert.equal(runCheck(["--root", root, "--html", join(root, "renderer.html"), "--asar", join(root, "absent.asar")]).code, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unsafe first duplicate directive cannot be hidden behind a safe one", () => {
  withRoot({ rendererCsp: "script-src 'unsafe-eval'; " + PRODUCTION_CSP }, root => {
    assert.equal(runCheck(["--root", root, "--html", join(root, "renderer.html")]).code, 1);
  });
});
