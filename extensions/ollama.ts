/**
 * Ollama and oMLX providers for Pi.
 *
 * The model list comes from the running server, not from models.json. Ollama:
 * `/api/tags` gives the names and capabilities, `/api/show` gives a model's
 * thinking levels and trained context, and `/api/ps` gives the context window
 * a loaded model actually reserved. oMLX is OpenAI-compatible only:
 * `/v1/models` plus `/v1/models/status` give ids, types, context windows, and
 * reasoning levels.
 */
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevelMap } from "@earendil-works/pi-ai";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * oMLX requires its main API key on management paths (`/v1/models/status`,
 * `/v1/models/<id>/load`) once one is set, and Pi must send it for inference
 * too. The key lives in `OMLX_API_KEY` (shell or `~/.ollama/ollama.env`), the
 * same file `ollama-ctl` loads. Read once at extension load.
 */
function resolveOmlxApiKey(): string | undefined {
  const fromEnv = process.env.OMLX_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  try {
    for (const line of readFileSync(join(homedir(), ".ollama", "ollama.env"), "utf8").split("\n")) {
      const match = /^\s*(?:export\s+)?OMLX_API_KEY\s*=\s*(.*?)\s*$/.exec(line);
      if (!match) continue;
      const value = match[1].replace(/^["']|["']$/g, "");
      if (value) return value;
    }
  } catch {
    // No ollama.env; run without a key.
  }
  return undefined;
}

const OMLX_API_KEY = resolveOmlxApiKey();
const OMLX_AUTH_HEADERS: Record<string, string> = OMLX_API_KEY ? { authorization: `Bearer ${OMLX_API_KEY}` } : {};

const PROVIDER_ID = "ollama";
const OMLX_PROVIDER_ID = "omlx";
const OLLAMA_URL = "http://127.0.0.1:11434";
const OMLX_URL = "http://127.0.0.1:8000";
/** Usage-tracking proxy, when running in the user's terminal. It logs token counts and forwards to the engine. */
const USAGE_PROXY_URL = "http://127.0.0.1:11435";

type DetectedEngine = {
  providerId: string;
  name: string;
  apiKey: string;
  baseUrl: string;
};

/**
 * oMLX answers `/v1/models/status`; Ollama answers `/v1/models` too, so a
 * bare `/v1/models` hit does not prove oMLX. Require both.
 */
async function probeOmlx(baseUrl: string, signal: AbortSignal): Promise<boolean> {
  try {
    const models = await fetch(`${baseUrl}/v1/models`, { signal, headers: OMLX_AUTH_HEADERS });
    if (!models.ok) return false;
    const status = await fetch(`${baseUrl}/v1/models/status`, { signal, headers: OMLX_AUTH_HEADERS });
    return status.ok;
  } catch {
    return false;
  }
}

async function probeOllama(baseUrl: string, signal: AbortSignal): Promise<boolean> {
  try {
    return (await fetch(`${baseUrl}/api/version`, { signal })).ok;
  } catch {
    return false;
  }
}

/**
 * Trailing slashes and a `/v1` suffix are stripped so every caller can append
 * its own path.
 */
function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, "").replace(/\/v1$/, "");
}

function engineFor(providerId: string, baseUrl: string): DetectedEngine {
  const omlx = providerId === OMLX_PROVIDER_ID;
  return {
    providerId,
    name: omlx ? "oMLX" : "Ollama",
    apiKey: omlx ? (OMLX_API_KEY ?? "omlx") : "ollama",
    baseUrl,
  };
}

type Probe = (baseUrl: string, signal: AbortSignal) => Promise<boolean>;

/**
 * Detect the engine in order: `OMLX_BASE_URL` and `OLLAMA_BASE_URL` as given
 * with no probe, then the proxy as oMLX, the proxy as Ollama, direct oMLX, and
 * direct Ollama. Nothing answering means Ollama on the direct port with an
 * empty catalog, as before.
 */
async function detectEngine(signal: AbortSignal): Promise<DetectedEngine> {
  const omlxOverride = process.env.OMLX_BASE_URL?.trim();
  if (omlxOverride) return engineFor(OMLX_PROVIDER_ID, normalizeBaseUrl(omlxOverride));
  const ollamaOverride = process.env.OLLAMA_BASE_URL?.trim();
  if (ollamaOverride) return engineFor(PROVIDER_ID, normalizeBaseUrl(ollamaOverride));

  const candidates: { providerId: string; baseUrl: string; probe: Probe }[] = [
    { providerId: OMLX_PROVIDER_ID, baseUrl: USAGE_PROXY_URL, probe: probeOmlx },
    { providerId: PROVIDER_ID, baseUrl: USAGE_PROXY_URL, probe: probeOllama },
    { providerId: OMLX_PROVIDER_ID, baseUrl: OMLX_URL, probe: probeOmlx },
    { providerId: PROVIDER_ID, baseUrl: OLLAMA_URL, probe: probeOllama },
  ];
  for (const candidate of candidates) {
    if (await candidate.probe(candidate.baseUrl, signal)) return engineFor(candidate.providerId, candidate.baseUrl);
  }
  return engineFor(PROVIDER_ID, OLLAMA_URL);
}
/**
 * Pi's global undici dispatcher waits 2s per address-family attempt, and .local hostnames resolve
 * link-local IPv6 first, so the IPv4 attempt only starts after about 2s. 10s leaves room for that.
 */
const STARTUP_TIMEOUT_MS = 10000;
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
/**
 * Last resort when neither engine reports a window: no loaded entry in
 * `/api/ps`, no `max_context_window` or `max_model_len` in `/v1/models/status`,
 * and no `OLLAMA_CONTEXT_LENGTH` in the Pi process environment. A loaded model
 * always reports what it reserved, and preload runs on `ollama-ctl start`, so
 * this only matters before the first load. Conservative on purpose: advertising
 * more than the runner reserved just gets prompts truncated.
 */
const FALLBACK_CONTEXT_WINDOW = 32768;

/** A positive integer from the named environment variable, when it holds one. */
function envPositiveInt(name: string): number | undefined {
  const raw = process.env[name];
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * oMLX advertises the window it is configured for, which is the trained
 * 1,048,576 for Glimmer when `max_context_window` is unset. On a 32 GB Mac that
 * stops Pi compacting until far past the prefill the machine can serve, so cap
 * it at the 131072 Ollama runs with, unless `OMLX_CONTEXT_WINDOW` overrides it.
 */
const OMLX_CONTEXT_CAP = envPositiveInt("OMLX_CONTEXT_WINDOW") ?? 131072;
/** Pi thinking levels above off, in ascending order. */
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

type OllamaTag = {
  name: string;
  capabilities?: string[];
};

type OllamaLoadedModel = {
  name: string;
  context_length?: number;
};

type OllamaShow = {
  capabilities?: string[];
  thinking?: { values?: unknown[] };
  model_info?: Record<string, unknown>;
};

async function ollamaJson<T>(baseUrl: string, path: string, init: RequestInit): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, init);
  if (!response.ok) {
    throw new Error(`Ollama ${path} returned ${response.status}`);
  }
  return (await response.json()) as T;
}

/**
 * Pi thinking levels mapped to Ollama `reasoning_effort` values. Ollama turns thinking off for
 * "none"; every other requested value is matched against the model's own thinking values.
 * A model without named values is binary, so one on level ("medium") covers thinking on.
 */
function thinkingLevelMapFor(values: unknown): ThinkingLevelMap {
  const named = Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];
  if (named.length === 0) {
    return { off: "none", minimal: null, low: null, medium: "medium", high: null, xhigh: null, max: null };
  }
  const map: ThinkingLevelMap = { off: "none" };
  for (const level of EFFORT_LEVELS) {
    map[level] = named.includes(level) ? level : null;
  }
  return map;
}

/** The context window the model was trained for, from `/api/show` `model_info`. */
function trainedContextWindow(show: OllamaShow): number | undefined {
  const info = show.model_info ?? {};
  const arch = info["general.architecture"];
  const value = typeof arch === "string" ? info[`${arch}.context_length`] : undefined;
  return typeof value === "number" && value > 0 ? value : undefined;
}

type ChatCompat = NonNullable<Extract<ProviderModelConfig, { type?: "chat" }>["compat"]>;

/** OpenAI-compatible request knobs both providers use. */
function openAiCompat(reasoning: boolean): ChatCompat {
  return {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: reasoning,
    supportsUsageInStreaming: true,
    supportsStrictMode: false,
    maxTokensField: "max_tokens",
    thinkingFormat: "openai",
  };
}

function toModelConfig(
  tag: OllamaTag,
  show: OllamaShow,
  loadedContextWindow: number | undefined,
  referenceContextWindow: number,
): ProviderModelConfig {
  const capabilities = tag.capabilities ?? show.capabilities ?? [];
  const reasoning = capabilities.includes("thinking");
  // A loaded model reports the window it actually reserved. Ollama clamps that to the trained
  // length, and /api/show reports the trained length only, which can be far larger.
  const contextWindow =
    loadedContextWindow ?? Math.min(trainedContextWindow(show) ?? referenceContextWindow, referenceContextWindow);

  return {
    type: "chat",
    id: tag.name,
    name: tag.name,
    input: capabilities.includes("vision") ? ["text", "image"] : ["text"],
    cost: COST,
    reasoning,
    ...(reasoning && { thinkingLevelMap: thinkingLevelMapFor(show.thinking?.values) }),
    contextWindow,
    maxTokens: contextWindow,
    compat: openAiCompat(reasoning),
  };
}

async function fetchOllamaModels(baseUrl: string, signal: AbortSignal): Promise<ProviderModelConfig[]> {
  const [tags, loaded] = await Promise.all([
    ollamaJson<{ models?: OllamaTag[] }>(baseUrl, "/api/tags", { signal }),
    ollamaJson<{ models?: OllamaLoadedModel[] }>(baseUrl, "/api/ps", { signal }).catch(() => ({ models: [] })),
  ]);

  const loadedContextWindows = new Map<string, number>();
  for (const model of loaded.models ?? []) {
    if (typeof model.context_length === "number" && model.context_length > 0) {
      loadedContextWindows.set(model.name, model.context_length);
    }
  }
  const referenceContextWindow =
    Math.max(0, ...loadedContextWindows.values()) || envPositiveInt("OLLAMA_CONTEXT_LENGTH") || FALLBACK_CONTEXT_WINDOW;

  return Promise.all(
    (tags.models ?? []).map(async (tag) => {
      const show = await ollamaJson<OllamaShow>(baseUrl, "/api/show", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: tag.name }),
        signal,
      }).catch((): OllamaShow => ({}));
      return toModelConfig(tag, show, loadedContextWindows.get(tag.name), referenceContextWindow);
    }),
  );
}

type OmlxModelEntry = {
  id: string;
  max_model_len?: number;
  model_type?: string | null;
};

type OmlxStatusModel = {
  id: string;
  loaded?: boolean;
  is_helper?: boolean;
  is_hidden?: boolean;
  max_context_window?: number;
  reasoning_levels?: unknown;
};

async function omlxJson<T>(baseUrl: string, path: string, init: RequestInit): Promise<T> {
  const headers = new Headers(init.headers);
  for (const [key, value] of Object.entries(OMLX_AUTH_HEADERS)) {
    headers.set(key, value);
  }
  const response = await fetch(`${baseUrl}${path}`, { ...init, headers });
  if (!response.ok) {
    throw new Error(`oMLX ${path} returned ${response.status}`);
  }
  return (await response.json()) as T;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && value > 0 ? value : undefined;
}

/** oMLX reasoning levels are the model's own strings, such as "low" through "xhigh". */
function thinkingLevelMapForOmlx(levels: unknown): ThinkingLevelMap {
  const named = Array.isArray(levels) ? levels.filter((value): value is string => typeof value === "string") : [];
  const map: ThinkingLevelMap = { off: named.includes("off") ? "none" : null };
  for (const level of EFFORT_LEVELS) {
    map[level] = named.includes(level) ? level : null;
  }
  return map;
}

function toOmlxModelConfig(entry: OmlxModelEntry, statusModel: OmlxStatusModel | undefined): ProviderModelConfig {
  const levels = Array.isArray(statusModel?.reasoning_levels)
    ? statusModel.reasoning_levels.filter((value): value is string => typeof value === "string")
    : [];
  const reasoning = levels.length > 0;
  const advertised =
    positiveNumber(statusModel?.max_context_window) ?? positiveNumber(entry.max_model_len) ?? FALLBACK_CONTEXT_WINDOW;
  const contextWindow = Math.min(advertised, OMLX_CONTEXT_CAP);
  return {
    type: "chat",
    id: entry.id,
    name: entry.id,
    input: entry.model_type === "vlm" ? ["text", "image"] : ["text"],
    cost: COST,
    reasoning,
    ...(reasoning && { thinkingLevelMap: thinkingLevelMapForOmlx(statusModel?.reasoning_levels) }),
    contextWindow,
    maxTokens: contextWindow,
    compat: openAiCompat(reasoning),
  };
}

/** DFlash drafters (`is_helper`) and hidden models cannot serve chat, and only llm/vlm can. */
function isChatModel(entry: OmlxModelEntry, statusModel: OmlxStatusModel | undefined): boolean {
  const type = entry.model_type;
  if (type != null && type !== "llm" && type !== "vlm") return false;
  return statusModel?.is_helper !== true && statusModel?.is_hidden !== true;
}

async function fetchOmlxModels(baseUrl: string, signal: AbortSignal): Promise<ProviderModelConfig[]> {
  const [list, status] = await Promise.all([
    omlxJson<{ data?: OmlxModelEntry[] }>(baseUrl, "/v1/models", { signal }),
    omlxJson<{ models?: OmlxStatusModel[] }>(baseUrl, "/v1/models/status", { signal }).catch(() => ({ models: [] as OmlxStatusModel[] })),
  ]);
  const statusById = new Map((status.models ?? []).map((model) => [model.id, model]));
  return (list.data ?? [])
    .filter((entry) => isChatModel(entry, statusById.get(entry.id)))
    .map((entry) => toOmlxModelConfig(entry, statusById.get(entry.id)));
}

async function fetchModelsFor(providerId: string, baseUrl: string, signal: AbortSignal): Promise<ProviderModelConfig[]> {
  return providerId === OMLX_PROVIDER_ID ? fetchOmlxModels(baseUrl, signal) : fetchOllamaModels(baseUrl, signal);
}

export default async function (pi: ExtensionAPI) {
  let detected: DetectedEngine = { providerId: PROVIDER_ID, name: "Ollama", apiKey: "ollama", baseUrl: OLLAMA_URL };
  let models: ProviderModelConfig[] = [];
  try {
    // Fetched at load so `pi --list-models` and print mode see the catalog without a session.
    const signal = AbortSignal.timeout(STARTUP_TIMEOUT_MS);
    detected = await detectEngine(signal);
    models = await fetchModelsFor(detected.providerId, detected.baseUrl, signal);
  } catch {
    // The engine may be down when Pi starts. refreshModels retries when Pi refreshes catalogs.
  }

  pi.registerProvider(detected.providerId, {
    name: detected.name,
    baseUrl: `${detected.baseUrl}/v1`,
    apiKey: detected.apiKey,
    api: "openai-completions",
    models,
    async refreshModels(context) {
      if (!context.allowNetwork || context.signal.aborted) return models;
      const refreshed = await fetchModelsFor(detected.providerId, detected.baseUrl, context.signal);
      if (context.signal.aborted) return models;
      models = refreshed;
      return models;
    },
  });
}
