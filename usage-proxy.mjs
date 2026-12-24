#!/usr/bin/env node
// Usage-tracking proxy for the local model stack (Ollama or oMLX).
//
// Listens on USAGE_PROXY_HOST:USAGE_PROXY_PORT (default 127.0.0.1:11435) and forwards
// everything to USAGE_PROXY_UPSTREAM (default http://127.0.0.1:11434). Neither engine
// keeps cumulative usage, but every inference response carries token counts, so this
// records one JSON line per inference request to ~/.ollama/usage.jsonl. All other
// traffic (tags, ps, show, pull, /admin, ...) passes through untouched and unlogged.
//
// Streaming OpenAI requests get stream_options.include_usage=true injected so the
// final SSE chunk carries a usage object. Native /api/* responses always carry counts
// in the final NDJSON object. Missing counts are logged as null, never estimated.
import http from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LISTEN_HOST = process.env.USAGE_PROXY_HOST || "127.0.0.1";
const LISTEN_PORT_RAW = process.env.USAGE_PROXY_PORT || "11435";
const LISTEN_PORT = Number(LISTEN_PORT_RAW);
const UPSTREAM = (process.env.USAGE_PROXY_UPSTREAM || "http://127.0.0.1:11434").replace(/\/+$/, "");
if (!Number.isInteger(LISTEN_PORT) || LISTEN_PORT < 1 || LISTEN_PORT > 65535) {
  console.error(`usage proxy: invalid USAGE_PROXY_PORT: ${LISTEN_PORT_RAW}`);
  process.exit(1);
}
const LOG_FILE = join(homedir(), ".ollama", "usage.jsonl");
const ENGINE = process.env.USAGE_PROXY_ENGINE || "ollama";
if (ENGINE !== "ollama" && ENGINE !== "omlx") {
  console.error(`usage proxy: invalid USAGE_PROXY_ENGINE: ${ENGINE}`);
  process.exit(1);
}
/** oMLX main API key. Stamped onto requests that need it; never onto admin paths. */
const OMLX_API_KEY = process.env.OMLX_API_KEY || "";
const INFERENCE_PATHS = new Set([
  "/api/generate",
  "/api/chat",
  "/v1/chat/completions",
  "/v1/completions",
]);
/**
 * Paths the proxy fronts for LAN clients that need oMLX's main API key. Admin
 * paths are excluded so admin still needs a real login session or a client key.
 * Inference and model listing are included, and any client Authorization is
 * replaced: the proxy is the trusted-LAN gateway and has no client auth of its
 * own, so a placeholder bearer from a client without the key must not leak
 * through and 401.
 */
function needsOmlxKey(path, isInference) {
  if (path === "/admin" || path.startsWith("/admin/")) return false;
  return isInference || path === "/v1/models" || path.startsWith("/v1/models/");
}
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

mkdirSync(join(homedir(), ".ollama"), { recursive: true });

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function parseNativeUsage(text) {
  let usage = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (isNum(obj.prompt_eval_count) || isNum(obj.eval_count)) usage = obj;
    } catch {
      // Partial or non-JSON line. Keep scanning.
    }
  }
  return usage;
}

function parseOpenAiUsage(text, contentType) {
  if (contentType.includes("text/event-stream")) {
    let usage = null;
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const obj = JSON.parse(data);
        if (obj.usage && (isNum(obj.usage.prompt_tokens) || isNum(obj.usage.completion_tokens))) {
          usage = obj.usage;
        }
      } catch {
        // Ignore keep-alive / non-JSON chunks.
      }
    }
    return usage;
  }
  try {
    const obj = JSON.parse(text);
    return obj.usage ?? null;
  } catch {
    return null;
  }
}

function record({ startedAt, model, path, status, durationMs, usage, native }) {
  const row = {
    ts: new Date(startedAt).toISOString(),
    engine: ENGINE,
    model,
    path,
    status,
    duration_ms: Math.round(durationMs),
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    cached_tokens: null,
    prompt_eval_duration_ms: null,
    eval_duration_ms: null,
  };
  if (usage) {
    if (native) {
      if (isNum(usage.prompt_eval_count)) row.prompt_tokens = usage.prompt_eval_count;
      if (isNum(usage.eval_count)) row.completion_tokens = usage.eval_count;
      if (isNum(usage.prompt_eval_duration)) row.prompt_eval_duration_ms = Math.round(usage.prompt_eval_duration / 1e6);
      if (isNum(usage.eval_duration)) row.eval_duration_ms = Math.round(usage.eval_duration / 1e6);
    } else {
      if (isNum(usage.prompt_tokens)) row.prompt_tokens = usage.prompt_tokens;
      if (isNum(usage.completion_tokens)) row.completion_tokens = usage.completion_tokens;
      if (isNum(usage.total_tokens)) row.total_tokens = usage.total_tokens;
      const cached = usage.prompt_tokens_details?.cached_tokens;
      if (isNum(cached)) row.cached_tokens = cached;
    }
    if (row.total_tokens === null && row.prompt_tokens !== null && row.completion_tokens !== null) {
      row.total_tokens = row.prompt_tokens + row.completion_tokens;
    }
  }
  try {
    appendFileSync(LOG_FILE, JSON.stringify(row) + "\n");
  } catch (err) {
    console.error(`usage proxy: failed to write ${LOG_FILE}: ${err.message}`);
  }
}

const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  const chunks = [];
  let bodyLength = 0;
  for await (const chunk of req) {
    chunks.push(chunk);
    bodyLength += chunk.length;
  }
  let body = Buffer.concat(chunks, bodyLength);
  let requestModel = null;

  const path = new URL(req.url, UPSTREAM).pathname;
  const isInference = INFERENCE_PATHS.has(path);

  if (isInference && req.method === "POST" && body.length > 0) {
    try {
      const parsed = JSON.parse(body.toString("utf8"));
      if (typeof parsed.model === "string") requestModel = parsed.model;
      if (path.startsWith("/v1/") && parsed.stream === true && !parsed.stream_options) {
        parsed.stream_options = { include_usage: true };
        body = Buffer.from(JSON.stringify(parsed));
      }
    } catch {
      // Forward the body as received. Usage will be logged as null if unparseable.
    }
  }

  const headers = { ...req.headers };
  delete headers["content-length"];
  delete headers["connection"];
  delete headers["host"];
  delete headers["transfer-encoding"];
  if (ENGINE === "omlx" && OMLX_API_KEY && needsOmlxKey(path, isInference)) {
    headers.authorization = `Bearer ${OMLX_API_KEY}`;
  }

  let upstream;
  try {
    upstream = await fetch(`${UPSTREAM}${req.url}`, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    });
  } catch (err) {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end(`usage proxy: upstream unreachable: ${err.message}`);
    return;
  }

  const contentType = upstream.headers.get("content-type") ?? "";
  res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));

  const captured = [];
  let capturedBytes = 0;
  const reader = upstream.body?.getReader();
  if (!reader) {
    res.end();
  } else {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
        if (isInference && capturedBytes < MAX_CAPTURE_BYTES) {
          captured.push(Buffer.from(value));
          capturedBytes += value.length;
        }
      }
    } catch (err) {
      console.error(`usage proxy: stream error for ${path}: ${err.message}`);
    }
  }
  res.end();

  if (isInference) {
    const text = Buffer.concat(captured).toString("utf8");
    const native = path.startsWith("/api/");
    const usage = native ? parseNativeUsage(text) : parseOpenAiUsage(text, contentType);
    record({
      startedAt,
      model: requestModel,
      path,
      status: upstream.status,
      durationMs: Date.now() - startedAt,
      usage,
      native,
    });
  }
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  const address = server.address();
  const host = address && typeof address === "object" ? address.address : LISTEN_HOST;
  const port = address && typeof address === "object" ? address.port : LISTEN_PORT;
  console.log(`usage proxy listening on ${host}:${port} -> ${UPSTREAM}`);
});
