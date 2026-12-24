#!/usr/bin/env node
// Usage timeline from ~/.ollama/usage.jsonl (written by usage-proxy.mjs).
// Usage: usage-report.mjs [hour|day] [--since <ISO>] [--model <name>] [--engine <name>]
// Buckets requests, prompt/completion/total tokens, and cached tokens.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const bucket = args[0] === "day" ? "day" : "hour";
const since = args.includes("--since") ? new Date(args[args.indexOf("--since") + 1]) : null;
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : null;
const engine = args.includes("--engine") ? args[args.indexOf("--engine") + 1] : null;

let rows;
try {
  rows = readFileSync(join(homedir(), ".ollama", "usage.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
} catch {
  console.log("no usage log yet (~/.ollama/usage.jsonl)");
  process.exit(0);
}

const sum = (r, k) => (typeof r[k] === "number" ? r[k] : 0);
const key = (ts) => {
  const d = new Date(ts);
  return bucket === "day"
    ? d.toISOString().slice(0, 10)
    : `${d.toISOString().slice(0, 13)}:00Z`;
};

const buckets = new Map();
for (const r of rows) {
  if (since && new Date(r.ts) < since) continue;
  if (model && r.model !== model) continue;
  if (engine && r.engine !== engine) continue;
  const b = buckets.get(key(r.ts)) ?? { requests: 0, prompt: 0, completion: 0, total: 0, cached: 0, seconds: 0 };
  b.requests += 1;
  b.prompt += sum(r, "prompt_tokens");
  b.completion += sum(r, "completion_tokens");
  b.total += sum(r, "total_tokens");
  b.cached += sum(r, "cached_tokens");
  b.seconds += sum(r, "duration_ms") / 1000;
  buckets.set(key(r.ts), b);
}

if (buckets.size === 0) {
  console.log("no requests in range");
  process.exit(0);
}

console.log(`${"bucket".padEnd(18)} ${"req".padStart(5)} ${"prompt".padStart(10)} ${"completion".padStart(11)} ${"total".padStart(10)} ${"cached".padStart(9)} ${"gen_sec".padStart(8)}`);
for (const [k, b] of [...buckets].sort()) {
  console.log(
    `${k.padEnd(18)} ${String(b.requests).padStart(5)} ${String(b.prompt).padStart(10)} ${String(b.completion).padStart(11)} ${String(b.total).padStart(10)} ${String(b.cached).padStart(9)} ${b.seconds.toFixed(1).padStart(8)}`,
  );
}
