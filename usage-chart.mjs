#!/usr/bin/env node
// Terminal bar chart of ~/.ollama/usage.jsonl (written by usage-proxy.mjs).
// Usage: usage-chart.mjs [hour|day] [--since <ISO>] [--model <name>] [--engine <name>] [--width <n>]
// Each bar is total tokens, split into cached prompt, new prompt, and completion.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const bucket = args[0] === "day" ? "day" : "hour";
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const since = opt("--since") ? new Date(opt("--since")) : null;
const model = opt("--model", null);
const engine = opt("--engine", null);
const width = Number(opt("--width", 44));
const color = process.stdout.isTTY && !args.includes("--no-color");

const rows = (() => {
  try {
    return readFileSync(join(homedir(), ".ollama", "usage.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
})();

const filtered = rows.filter(
  (r) => (!since || new Date(r.ts) >= since) && (!model || r.model === model) && (!engine || r.engine === engine),
);
if (filtered.length === 0) {
  console.log("no usage log yet (~/.ollama/usage.jsonl) or no requests in range");
  process.exit(0);
}

const num = (r, k) => (typeof r[k] === "number" ? r[k] : 0);
const key = (ts) => {
  const d = new Date(ts);
  return bucket === "day" ? d.toISOString().slice(0, 10) : `${d.toISOString().slice(0, 13)}:00`;
};

const buckets = new Map();
for (const r of filtered) {
  const b = buckets.get(key(r.ts)) ?? { requests: 0, prompt: 0, completion: 0, cached: 0, ms: 0 };
  const prompt = num(r, "prompt_tokens");
  const cached = Math.min(num(r, "cached_tokens"), prompt);
  b.requests += 1;
  b.prompt += prompt;
  b.completion += num(r, "completion_tokens");
  b.cached += cached;
  b.ms += num(r, "duration_ms");
  buckets.set(key(r.ts), b);
}

const series = [...buckets].sort(([a], [b]) => (a < b ? -1 : 1));
const maxTotal = Math.max(...series.map(([, b]) => b.cached + (b.prompt - b.cached) + b.completion));

const fmt = (n) => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
};

// Split a bar width across segments using largest remainders so widths sum exactly.
function splitWidths(parts, totalWidth) {
  const sum = parts.reduce((a, b) => a + b, 0);
  if (sum === 0 || totalWidth === 0) return parts.map(() => 0);
  const exact = parts.map((p) => (p / sum) * totalWidth);
  const widths = exact.map(Math.floor);
  let left = totalWidth - widths.reduce((a, b) => a + b, 0);
  const order = exact
    .map((v, i) => [v - Math.floor(v), i])
    .sort((a, b) => b[0] - a[0]);
  for (let i = 0; left > 0; i = (i + 1) % order.length, left--) widths[order[i][1]] += 1;
  return widths;
}

const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const cachedChar = paint("90", "░");
const newChar = paint("36", "█");
const completionChar = paint("35", "▓");

const modelNames = [...new Set(filtered.map((r) => r.model))].join(", ");
const totals = series.reduce(
  (a, [, b]) => {
    a.requests += b.requests;
    a.prompt += b.prompt;
    a.completion += b.completion;
    a.cached += b.cached;
    a.ms += b.ms;
    return a;
  },
  { requests: 0, prompt: 0, completion: 0, cached: 0, ms: 0 },
);

console.log(`Local token usage  ${filtered[0].ts.slice(0, 16).replace("T", " ")}Z -> ${filtered.at(-1).ts.slice(0, 16).replace("T", " ")}Z`);
console.log(`model: ${modelNames}`);
console.log("");
console.log(
  `${"bucket".padEnd(16)} ${"req".padStart(4)} ${"total".padStart(9)} ${"cache%".padStart(6)}  ${"".padEnd(width)}  completion`,
);
for (const [k, b] of series) {
  const total = b.cached + (b.prompt - b.cached) + b.completion;
  const barWidth = maxTotal > 0 ? Math.max(1, Math.round((total / maxTotal) * width)) : 0;
  const [wc, wn, wcomp] = splitWidths([b.cached, b.prompt - b.cached, b.completion], barWidth);
  const bar = cachedChar.repeat(wc) + newChar.repeat(wn) + completionChar.repeat(wcomp);
  const cachePct = b.prompt > 0 ? `${Math.round((b.cached / b.prompt) * 100)}%` : "-";
  console.log(
    `${k.padEnd(16)} ${String(b.requests).padStart(4)} ${fmt(total).padStart(9)} ${cachePct.padStart(6)}  ${bar}${" ".repeat(width - barWidth)}  ${fmt(b.completion)}`,
  );
}

const hitPct = totals.prompt > 0 ? Math.round((totals.cached / totals.prompt) * 100) : 0;
console.log("");
console.log(
  `total  ${totals.requests} requests  ${fmt(totals.prompt)} prompt (${fmt(totals.cached)} cached, ${hitPct}%)  ${fmt(totals.completion)} completion  ${fmt(totals.prompt + totals.completion)} tokens  ${(totals.ms / 1000).toFixed(0)}s`,
);
console.log(`bar: ${cachedChar} cached prompt  ${newChar} new prompt  ${completionChar} completion`);
