#!/usr/bin/env node
/**
 * Session-read latency baseline through an isolated real Host process.
 *
 * Measures end-to-end `session.get` latency (the RPC holds the shared state
 * lock through transcript read and decoration, not reply serialization) for synthetic short / medium / long transcripts, serial and
 * concurrent. Use the same machine, build mode and dataset before and after
 * a concurrency or IO change.
 *
 * Usage:
 *   node scripts/perf-session-read.mjs
 *   node scripts/perf-session-read.mjs --rounds 20 --sizes 20,200,800 --json
 */
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { finished } from "node:stream/promises";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {
    rounds: 12,
    concurrency: 4,
    sizes: [20, 150, 400],
    json: false,
    keep: false,
    lockTiming: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--rounds") {
      options.rounds = Number.parseInt(args[index + 1] ?? "", 10);
      index += 1;
    } else if (arg === "--concurrency") {
      options.concurrency = Number.parseInt(args[index + 1] ?? "", 10);
      index += 1;
    } else if (arg === "--sizes") {
      options.sizes = (args[index + 1] ?? "")
        .split(",")
        .map((value) => Number.parseInt(value.trim(), 10))
        .filter((value) => Number.isFinite(value) && value > 0);
      index += 1;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--keep") {
      options.keep = true;
    } else if (arg === "--lock-timing") {
      options.lockTiming = true;
    }
  }
  if (!Number.isFinite(options.rounds) || options.rounds < 1) options.rounds = 12;
  if (!Number.isFinite(options.concurrency) || options.concurrency < 1) {
    options.concurrency = 4;
  }
  if (options.sizes.length === 0) options.sizes = [20, 150, 400];
  return options;
}

const CREATED_AT = "2026-10-11T00:00:00.000Z";
const READ_PARAMS = { messageLimit: 100, contentLimit: 20_000 };

function messageFor(index) {
  return {
    id: "message-" + String(index).padStart(4, "0"),
    role: "user",
    content: ("合成会话 " + index + " 🙂 ").repeat(120),
    createdAt: CREATED_AT,
    status: "complete",
  };
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    count: sorted.length,
    minMs: sorted[0] ?? 0,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    maxMs: sorted[sorted.length - 1] ?? 0,
  };
}

async function timed(call) {
  const started = performance.now();
  await call();
  return performance.now() - started;
}

async function createSession(host, workspace, label, messageCount) {
  const created = await host.call("session.create", {
    title: "Perf baseline " + label,
    mode: "agent",
    projectPath: workspace,
  });
  const sessionId = created.session.id;
  for (let index = 0; index < messageCount; index += 1) {
    await host.call("session.appendMessage", {
      sessionId,
      message: messageFor(index),
    });
  }
  return sessionId;
}

export function collectTiming(stderr, groups) {
  const seen = new Set();
  const samples = new Map();
  const fields = ["wait", "read", "decorate", "total"];
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.includes("pi.rpc.lock_timing")) continue;
    const parsed = /^pi\.rpc\.lock_timing method=session\.get probe=(\d+) wait_ms=(\d+\.\d+) read_ms=(\d+\.\d+) decorate_ms=(\d+\.\d+) total_ms=(\d+\.\d+)$/.exec(line);
    if (!parsed) throw new Error("Malformed timing probe");
    const id = Number(parsed[1]);
    if (id >= groups.length || seen.has(id)) throw new Error("Unexpected timing probe " + id);
    seen.add(id);
    const group = groups[id];
    if (group === "warmup") continue;
    if (!samples.has(group)) samples.set(group, []);
    samples.get(group).push(parsed.slice(2).map(Number));
  }
  if (seen.size !== groups.length) throw new Error("Missing timing probes: " + (groups.length - seen.size));
  return Object.fromEntries(Array.from(samples, ([group, rows]) => [
    group, Object.fromEntries(fields.map((name, i) => [name, summarize(rows.map(row => row[i]))])),
  ]));
}

async function measure(read, ids, rounds, group, warmups) {
  const batches = [];
  const requests = [];
  for (let round = -warmups; round < rounds; round++) {
    const started = performance.now();
    const times = await Promise.all(ids.map(id =>
      timed(() => read(id, round < 0 ? "warmup" : group)),
    ));
    if (round >= 0) {
      batches.push(performance.now() - started);
      requests.push(...times);
    }
  }
  return { batches: summarize(batches), perRequest: summarize(requests) };
}

async function main() {
  const options = parseArgs();
  const temp = await mkdtemp(join(tmpdir(), "pi-perf-session-"));
  const dataDir = join(temp, "data");
  const workspace = join(temp, "workspace");
  const host = new Host(resolveHostBinary(), dataDir, {
    env: {
      OPENAI_API_KEY: "",
      ANTHROPIC_API_KEY: "",
      GOOGLE_API_KEY: "",
      OPENROUTER_API_KEY: "",
      PI_DESKTOP_TEST_API_KEY: "",
      PI_DESKTOP_TEST_BASE_URL: "",
      PI_DESKTOP_TEST_MODEL: "",
      ...(options.lockTiming ? { PI_RPC_LOCK_TIMING: "1" } : {}),
    },
  });
  const report = {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    rounds: options.rounds,
    concurrency: options.concurrency,
    datasets: [],
    concurrent: null,
    lockTiming: null,
  };
  const groups = [];
  const read = (id, group) => host.call("session.get", {
    id, ...READ_PARAMS,
    ...(options.lockTiming ? { timingProbe: groups.push(group) - 1 } : {}),
  });
  try {
    await mkdir(workspace, { recursive: true });
    await host.start();

    const bySize = new Map();
    for (const size of options.sizes) {
      const sessionId = await createSession(host, workspace, String(size), size);
      const transcriptPath = join(dataDir, "sessions", sessionId + ".jsonl");
      const bytes = (await stat(transcriptPath)).size;
      const { perRequest: serial } = await measure(read, [sessionId], options.rounds, "serial-" + size, 3);
      report.datasets.push({ messages: size, transcriptBytes: bytes, serial });
      bySize.set(size, sessionId);
    }

    const mediumSize = options.sizes[Math.floor(options.sizes.length / 2)];
    const concurrentIds = [bySize.get(mediumSize)];
    while (concurrentIds.length < options.concurrency) {
      const sessionId = await createSession(host, workspace, "concurrent", mediumSize);
      concurrentIds.push(sessionId);
    }
    const stderr = host.child.stderr;
    report.concurrent = {
      messages: mediumSize,
      sessions: concurrentIds.length,
      ...(await measure(read, concurrentIds, options.rounds, "concurrent", 1)),
    };
    await host.stop();
    if (options.lockTiming) {
      if (!stderr.readableEnded) await finished(stderr);
      report.lockTiming = collectTiming(host.stderr, groups);
    }
  } finally {
    await host.stop().catch(() => {});
    if (options.keep) {
      console.error("Kept fixture at " + temp);
    } else {
      await rm(temp, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    }
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log("Session read latency baseline (end-to-end RPC, includes lock wait + read + parse + serialize)");
  console.log("Platform: " + report.platform + " · Node " + report.node + " · rounds: " + report.rounds);
  console.log("");
  console.log("Serial session.get (messageLimit 100, contentLimit 20000)");
  console.log("  messages  transcriptBytes  p50Ms   p95Ms   minMs   maxMs");
  for (const dataset of report.datasets) {
    const s = dataset.serial;
    console.log(
      "  " +
        String(dataset.messages).padEnd(8) +
        "  " +
        String(dataset.transcriptBytes).padEnd(15) +
        "  " +
        s.p50Ms.toFixed(2).padStart(6) +
        "  " +
        s.p95Ms.toFixed(2).padStart(6) +
        "  " +
        s.minMs.toFixed(2).padStart(6) +
        "  " +
        s.maxMs.toFixed(2).padStart(6),
    );
  }
  if (report.concurrent) {
    const c = report.concurrent;
    console.log("");
    console.log(
      "Concurrent session.get across " +
        c.sessions +
        " sessions (" +
        c.messages +
        " messages each)",
    );
    console.log(
      "  batch p50Ms: " +
        c.batches.p50Ms.toFixed(2) +
        " · per-request p50: " +
        c.perRequest.p50Ms.toFixed(2) +
        " · p95: " +
        c.perRequest.p95Ms.toFixed(2) +
        " · max: " +
        c.perRequest.maxMs.toFixed(2),
    );
  }
  if (options.lockTiming) {
    console.log("");
    console.log("Lock timing by workload (ms):", report.lockTiming);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
