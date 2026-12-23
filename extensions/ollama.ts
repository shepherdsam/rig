/**
 * Ollama provider for Pi.
 *
 * The model list comes from the running server, not from models.json. `/api/tags` gives the
 * names and capabilities, `/api/show` gives a model's thinking levels and trained context, and
 * `/api/ps` gives the context window a loaded model actually reserved.
 */
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevelMap } from "@earendil-works/pi-ai";

const PROVIDER_ID = "ollama";
const OLLAMA_URL = "http://127.0.0.1:11434";
/** Usage-tracking proxy, when running in the user's terminal. It logs token counts and forwards to Ollama. */
const USAGE_PROXY_URL = "http://127.0.0.1:11435";

/**
 * Base URL with no trailing slash and no `/v1` suffix. `OLLAMA_BASE_URL` wins verbatim when set,
 * with no probe or local fallback, so a remote endpoint that is down surfaces as an empty catalog.
 * Otherwise use the proxy when it answers, else Ollama directly, so Pi works whether or not the
 * proxy is up.
 */
async function resolveBaseUrl(signal: AbortSignal): Promise<string> {
  const override = process.env.OLLAMA_BASE_URL?.trim();
  if (override) {
    return override.replace(/\/+$/, "").replace(/\/v1$/, "");
  }
  try {
    const response = await fetch(`${USAGE_PROXY_URL}/api/version`, { signal });
    if (response.ok) return USAGE_PROXY_URL;
  } catch {
    // Proxy not running.
  }
  return OLLAMA_URL;
}
/**
 * Pi's global undici dispatcher waits 2s per address-family attempt, and .local hostnames resolve
 * link-local IPv6 first, so the IPv4 attempt only starts after about 2s. 10s leaves room for that.
 */
const STARTUP_TIMEOUT_MS = 10000;
const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
/**
 * Last resort for a model with no loaded entry in `/api/ps` and no
 * `OLLAMA_CONTEXT_LENGTH` in the Pi process environment. A loaded model always
 * reports the window it actually reserved, and preload runs on `ollama-ctl
 * start`, so this only matters before the first load. Conservative on purpose:
 * the server default is machine-dependent, and advertising more than the
 * runner reserved just gets prompts truncated.
 */
const FALLBACK_CONTEXT_WINDOW = 32768;

/** `OLLAMA_CONTEXT_LENGTH` from the environment, when it is a positive integer. */
function envContextWindow(): number | undefined {
  const value = process.env.OLLAMA_CONTEXT_LENGTH;
  const parsed = value ? Number(value) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}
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
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: reasoning,
      supportsUsageInStreaming: true,
      supportsStrictMode: false,
      maxTokensField: "max_tokens",
      thinkingFormat: "openai",
    },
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
    Math.max(0, ...loadedContextWindows.values()) || envContextWindow() || FALLBACK_CONTEXT_WINDOW;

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

export default async function (pi: ExtensionAPI) {
  let baseUrl = OLLAMA_URL;
  let models: ProviderModelConfig[] = [];
  try {
    // Fetched at load so `pi --list-models` and print mode see the catalog without a session.
    const signal = AbortSignal.timeout(STARTUP_TIMEOUT_MS);
    baseUrl = await resolveBaseUrl(signal);
    models = await fetchOllamaModels(baseUrl, signal);
  } catch {
    // Ollama may be down when Pi starts. refreshModels retries when Pi refreshes catalogs.
  }

  pi.registerProvider(PROVIDER_ID, {
    name: "Ollama",
    baseUrl: `${baseUrl}/v1`,
    apiKey: "ollama",
    api: "openai-completions",
    models,
    async refreshModels(context) {
      if (!context.allowNetwork || context.signal.aborted) return models;
      const refreshed = await fetchOllamaModels(baseUrl, context.signal);
      if (context.signal.aborted) return models;
      models = refreshed;
      return models;
    },
  });
}
