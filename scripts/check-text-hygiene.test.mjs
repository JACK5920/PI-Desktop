import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-text-hygiene.mjs", import.meta.url));

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepo() {
  const dir = mkdtempSync(join(tmpdir(), "text-hygiene-"));
  git(dir, ["init", "-b", "main"]);
  return dir;
}

function runCheck(root) {
  try {
    const stdout = execFileSync("node", [script, "--root", root], {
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

test("passes for clean tracked text files", () => {
  const dir = initRepo();
  try {
    writeFileSync(join(dir, "clean.ts"), "export const ok = 1;\n");
    const result = runCheck(dir);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Text files scanned: 1/);
    assert.match(result.stdout, /Text hygiene check passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails for a raw NUL byte with its offset", () => {
  const dir = initRepo();
  try {
    writeFileSync(join(dir, "nul.ts"), Buffer.from("const a = `x\0y`;\n"));
    const result = runCheck(dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /nul\.ts: raw NUL byte at offset 12/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails for a UTF-8 BOM", () => {
  const dir = initRepo();
  try {
    writeFileSync(join(dir, "bom.ts"), Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from("export const ok = 1;\n")]));
    const result = runCheck(dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /bom\.ts: UTF-8 BOM at byte 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ignores excluded directories and non-text extensions", () => {
  const dir = initRepo();
  try {
    writeFileSync(join(dir, "clean.ts"), "export const ok = 1;\n");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "bad.ts"), Buffer.from("x\0y"));
    writeFileSync(join(dir, "image.png"), Buffer.from([0x00, 0x01, 0x02]));
    const result = runCheck(dir);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Text files scanned: 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails outside a Git work tree instead of reporting a false pass", () => {
  const dir = mkdtempSync(join(tmpdir(), "text-hygiene-nogit-"));
  try {
    writeFileSync(join(dir, "clean.ts"), "export const ok = 1;\n");
    const result = runCheck(dir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /requires a Git work tree/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
