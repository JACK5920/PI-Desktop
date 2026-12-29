#!/usr/bin/env node
/**
 * Text hygiene check: tracked source text must not contain raw NUL bytes or a
 * UTF-8 BOM.
 *
 * Usage:
 *   node scripts/check-text-hygiene.mjs
 *   node scripts/check-text-hygiene.mjs --root <dir>
 *
 * A raw NUL byte makes Git and other text tools treat a source file as binary,
 * hiding its diffs from review. A BOM is invisible in most editors and can
 * break tooling that does not expect it. Both are written as visible source
 * escapes (`\u0000`) or omitted instead.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".mts",
  ".cjs",
  ".css",
  ".rs",
]);
const EXCLUDED_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-bundle",
  "out",
  "release",
  "target",
  "target2",
  "coverage",
]);

function parseArgs() {
  const args = process.argv.slice(2);
  let root = process.cwd();
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--root") {
      root = resolve(args[index + 1] ?? "");
      index += 1;
    }
  }
  return { root };
}

function isExcluded(filePath) {
  return filePath
    .split("/")
    .some((segment) => EXCLUDED_SEGMENTS.has(segment));
}

function trackedTextFiles(root) {
  const output = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return output
    .split("\n")
    .filter(Boolean)
    .filter((filePath) => TEXT_EXTENSIONS.has(extname(filePath)))
    .filter((filePath) => !isExcluded(filePath));
}

export function inspectText(buffer) {
  const hasBom =
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf;
  const firstNul = buffer.indexOf(0);
  return { hasBom, firstNul };
}

function main() {
  const { root } = parseArgs();
  if (!existsSync(join(root, ".git"))) {
    console.error(
      "Text hygiene check requires a Git work tree at " + root + ".",
    );
    process.exitCode = 1;
    return;
  }
  const failures = [];
  let scanned = 0;
  for (const filePath of trackedTextFiles(root)) {
    const fullPath = join(root, filePath);
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) continue;
    scanned += 1;
    const buffer = readFileSync(fullPath);
    const { hasBom, firstNul } = inspectText(buffer);
    if (hasBom) {
      failures.push(filePath + ": UTF-8 BOM at byte 0");
    }
    if (firstNul !== -1) {
      failures.push(filePath + ": raw NUL byte at offset " + firstNul);
    }
  }
  console.log("Text hygiene metrics");
  console.log("  Text files scanned: " + scanned);
  console.log("  Violations: " + failures.length);
  if (failures.length > 0) {
    console.error("");
    console.error("Text hygiene check failed");
    for (const failure of failures) console.error("  " + failure);
    process.exitCode = 1;
  } else {
    console.log("");
    console.log("Text hygiene check passed");
  }
}

main();
