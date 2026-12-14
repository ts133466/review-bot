/**
 * Builds the AI provider each task uses, from settings.
 *
 *   AI_PROVIDER / AI_MODEL           default for every task
 *   REVIEW_PROVIDER / REVIEW_MODEL   override for code review
 *   E2E_PROVIDER / E2E_MODEL         override for e2e failure analysis
 *   CHANGELOG_PROVIDER / CHANGELOG_MODEL   override for release-note entries
 *
 * AI_API_KEY, AI_BASE_URL, AI_STRUCTURED_OUTPUT and AI_REASONING_EFFORT apply to tasks that use AI_PROVIDER.
 * <TASK>_API_KEY, <TASK>_BASE_URL, <TASK>_STRUCTURED_OUTPUT and <TASK>_REASONING_EFFORT (TASK = REVIEW,
 * E2E or CHANGELOG) apply to one task, whichever provider it uses, and win over the AI_* values.
 * Any provider can also take its key from its usual variable (OPENAI_API_KEY, XAI_API_KEY, ...).
 *
 * Legacy: with AI_MODEL unset and Claude for everything, REVIEW_MODEL also sets the e2e and
 * changelog model, as it did before providers were swappable.
 *
 * Fallbacks: AI_FALLBACK (every task) or <TASK>_FALLBACK (one task; "none" turns it off) lists
 * providers to use when the main one has reached its quota or rate limit, or is down, as
 * "provider:model" separated by commas, e.g. "openai:gpt-5,gemini:gemini-2.5-pro". A fallback
 * on the task's own provider reuses that provider's key and address; one on AI_PROVIDER uses the
 * AI_* values; any other uses its usual key variable and the preset's address.
 */
import { createHash } from "node:crypto";
import { AnthropicProvider } from "./anthropic.js";
import { Cooldowns, FallbackProvider } from "./fallback.js";
import { OpenAiCompatibleProvider, type StructuredMode } from "./openaiCompatible.js";
import { PRESETS, type ProviderName, type ProviderPreset } from "./presets.js";
import { AiError, type AiProvider } from "./types.js";

export * from "./types.js";
export { Cooldowns, FallbackProvider, shouldFallBack } from "./fallback.js";
export { PRESETS, PROVIDER_NAMES, type ProviderName } from "./presets.js";

export const TASKS = ["review", "e2e", "changelog"] as const;
export type AiTask = (typeof TASKS)[number];
export type AiClients = Record<AiTask, AiProvider>;

/** Everything needed to build one provider. */
export interface ProviderSpec {
  provider: ProviderName;
  model: string;
  apiKey?: string;
  baseURL?: string;
  structuredOutput?: StructuredMode;
  reasoningEffort?: boolean;
  maxRetries?: number;
  /** Providers to try in order when this one has reached its quota or is down. */
  fallbacks?: ProviderSpec[];
}

type TaskPrefix = "REVIEW" | "E2E" | "CHANGELOG";
type TaskSettings = {
  [P in TaskPrefix as `${P}_PROVIDER`]?: ProviderName;
} & {
  [P in TaskPrefix as `${P}_MODEL` | `${P}_API_KEY` | `${P}_BASE_URL`]?: string;
} & {
  [P in TaskPrefix as `${P}_STRUCTURED_OUTPUT`]?: StructuredMode;
} & {
  [P in TaskPrefix as `${P}_REASONING_EFFORT`]?: "on" | "off";
} & {
  [P in TaskPrefix as `${P}_FALLBACK`]?: string;
};

export type AiSettings = TaskSettings & {
  AI_PROVIDER: ProviderName;
  AI_MODEL?: string;
  AI_API_KEY?: string;
  AI_BASE_URL?: string;
  AI_STRUCTURED_OUTPUT?: StructuredMode;
  AI_REASONING_EFFORT?: "on" | "off";
  /** Comma-separated "provider:model" list tried when a task's provider has reached its quota. */
  AI_FALLBACK?: string;
  /** How long a provider that reported a quota or rate limit is skipped, when it didn't say. Default 300. */
  AI_FALLBACK_COOLDOWN_SECONDS?: number;
};

const TASK_PREFIX: Record<AiTask, TaskPrefix> = { review: "REVIEW", e2e: "E2E", changelog: "CHANGELOG" };

/** Where each task's model setting came from, for the startup log. */
export type ModelSource = Record<AiTask, string>;

/** Works out provider, model and credentials for each task. Throws a readable error for anything missing. */
export function resolveSpecs(s: AiSettings, env: NodeJS.ProcessEnv): Record<AiTask, ProviderSpec> {
  return resolveSpecsWithSources(s, env).specs;
}

export function resolveSpecsWithSources(s: AiSettings, env: NodeJS.ProcessEnv): { specs: Record<AiTask, ProviderSpec>; modelSource: ModelSource } {
  const specs = {} as Record<AiTask, ProviderSpec>;
  const modelSource = {} as ModelSource;
  const reviewProvider = s.REVIEW_PROVIDER ?? s.AI_PROVIDER;
  for (const task of TASKS) {
    const P = TASK_PREFIX[task];
    const providerKey = `${P}_PROVIDER` as const;
    const modelKey = `${P}_MODEL` as const;
    const provider = s[providerKey] ?? s.AI_PROVIDER;
    const preset: ProviderPreset = PRESETS[provider];
    // AI_* settings only apply to tasks that use AI_PROVIDER: a Claude model name means nothing to Grok,
    // and an Ollama address means nothing to OpenAI. Per-task REVIEW_*/E2E_*/CHANGELOG_* settings apply to any provider.
    const isDefault = provider === s.AI_PROVIDER;
    const fromDefault = <T>(v: T | undefined) => (isDefault ? v : undefined);
    // Before providers were swappable, REVIEW_MODEL set the Claude model for every task. Keep that for
    // existing Claude setups (no AI_MODEL), so e2e analysis and release notes don't silently change model.
    const legacyModel =
      task !== "review" && provider === "anthropic" && reviewProvider === "anthropic" && !s.AI_MODEL ? s.REVIEW_MODEL : undefined;
    const candidates: [string, string | undefined][] = [
      [modelKey, s[modelKey]],
      ["AI_MODEL", fromDefault(s.AI_MODEL)],
      ["REVIEW_MODEL (legacy: also used for e2e and release notes while AI_MODEL is unset)", legacyModel],
      [`${preset.label} default`, preset.defaultModel],
    ];
    const [source, model] = candidates.find(([, v]) => v) ?? ["", undefined];
    if (!model) {
      const key = s[providerKey] ? modelKey : "AI_MODEL";
      throw new AiError(`Set ${key} to a ${preset.label} model, e.g. ${key}=${preset.exampleModel}`, "config", false);
    }
    // Catches a REVIEW_MODEL=claude-... left over from before providers were swappable. Only
    // Anthropic serves bare "claude-" names (OpenRouter uses "anthropic/claude-..."); a custom
    // OpenAI-compatible gateway might, so it's left alone.
    if (provider !== "anthropic" && provider !== "openai-compatible" && /^claude-/i.test(model)) {
      const key = s[modelKey] ? modelKey : "AI_MODEL";
      throw new AiError(
        `${key}=${model} is a Claude model, but the ${task} task uses ${preset.label}. ` +
          `Remove ${key} or set it to a ${preset.label} model (e.g. ${preset.exampleModel})` +
          (key === modelKey ? `, or set ${providerKey}=anthropic. ${modelKey} applies to the ${task} task only.` : "."),
        "config",
        false,
      );
    }
    // The variable to suggest in error messages: AI_* for the default provider, else the task's own.
    const keyName = (suffix: string) => (isDefault ? `AI_${suffix}` : `${P}_${suffix}`);
    const apiKey = s[`${P}_API_KEY`] ?? fromDefault(s.AI_API_KEY) ?? preset.apiKeyEnv.map((k) => env[k]).find(Boolean);
    if (preset.apiKeyRequired && !apiKey) {
      throw new AiError(`Set ${preset.apiKeyEnv[0]} (or ${keyName("API_KEY")}) for ${preset.label}`, "config", false);
    }
    const baseURL = s[`${P}_BASE_URL`] ?? fromDefault(s.AI_BASE_URL) ?? ("baseURL" in preset ? preset.baseURL : undefined);
    if (provider === "openai-compatible" && !baseURL) {
      throw new AiError(
        `Set ${keyName("BASE_URL")} to the API's address for the ${task} task, e.g. http://my-llm-server:8000/v1`,
        "config",
        false,
      );
    }
    const effort = s[`${P}_REASONING_EFFORT`] ?? fromDefault(s.AI_REASONING_EFFORT);
    const primary: ProviderSpec = {
      provider,
      model,
      apiKey,
      baseURL,
      structuredOutput:
        s[`${P}_STRUCTURED_OUTPUT`] ?? fromDefault(s.AI_STRUCTURED_OUTPUT) ?? ("structuredOutput" in preset ? preset.structuredOutput : undefined),
      reasoningEffort: effort ? effort === "on" : "reasoningEffort" in preset ? preset.reasoningEffort : undefined,
    };
    const fallbackKey = s[`${P}_FALLBACK`] ? `${P}_FALLBACK` : "AI_FALLBACK";
    const fallbacks = parseFallbacks(s[`${P}_FALLBACK`] ?? s.AI_FALLBACK).map((entry) =>
      resolveFallback(entry, fallbackKey, task, primary, s, env),
    );
    specs[task] = fallbacks.length ? { ...primary, fallbacks } : primary;
    modelSource[task] = source;
  }
  return { specs, modelSource };
}

/** "openai:gpt-5, gemini" -> [{provider: "openai", model: "gpt-5"}, {provider: "gemini"}]. "none" or empty -> []. */
export function parseFallbacks(raw: string | undefined): { provider: string; model?: string }[] {
  if (!raw || raw.trim().toLowerCase() === "none") return [];
  return raw
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => {
      // Split on the first colon only: Ollama model names contain one (qwen2.5-coder:32b).
      const i = e.indexOf(":");
      return i < 0 ? { provider: e } : { provider: e.slice(0, i).trim(), model: e.slice(i + 1).trim() || undefined };
    });
}

function resolveFallback(
  entry: { provider: string; model?: string },
  key: string,
  task: AiTask,
  primary: ProviderSpec,
  s: AiSettings,
  env: NodeJS.ProcessEnv,
): ProviderSpec {
  if (!(entry.provider in PRESETS)) {
    throw new AiError(`${key}: unknown provider "${entry.provider}". Use one of: ${Object.keys(PRESETS).join(", ")}`, "config", false);
  }
  const provider = entry.provider as ProviderName;
  const preset: ProviderPreset = PRESETS[provider];
  const sameAsPrimary = provider === primary.provider;
  const isDefault = provider === s.AI_PROVIDER;
  const model = entry.model ?? (isDefault && !sameAsPrimary ? s.AI_MODEL : undefined) ?? preset.defaultModel;
  if (!model) throw new AiError(`${key}: give a model for ${provider}, e.g. ${provider}:${preset.exampleModel}`, "config", false);
  if (sameAsPrimary && model === primary.model) {
    throw new AiError(`${key}: ${provider}:${model} is already the ${task} task's main model; list a different provider or model`, "config", false);
  }
  if (provider !== "anthropic" && provider !== "openai-compatible" && /^claude-/i.test(model)) {
    throw new AiError(`${key}: ${model} is a Claude model, but the fallback provider is ${preset.label}`, "config", false);
  }
  // Same provider as the task: same account and address. AI_PROVIDER: the AI_* values. Otherwise the preset.
  if (sameAsPrimary) return { ...primary, model, fallbacks: undefined };
  const apiKey = (isDefault ? s.AI_API_KEY : undefined) ?? preset.apiKeyEnv.map((k) => env[k]).find(Boolean);
  if (preset.apiKeyRequired && !apiKey) {
    throw new AiError(`${key} uses ${preset.label}: set ${preset.apiKeyEnv[0]}`, "config", false);
  }
  const baseURL = (isDefault ? s.AI_BASE_URL : undefined) ?? ("baseURL" in preset ? preset.baseURL : undefined);
  if (provider === "openai-compatible" && !baseURL) {
    throw new AiError(`${key}: openai-compatible needs an address; it can only be a fallback when it is AI_PROVIDER (with AI_BASE_URL) or the task's own provider`, "config", false);
  }
  const effort = isDefault ? s.AI_REASONING_EFFORT : undefined;
  return {
    provider,
    model,
    apiKey,
    baseURL,
    structuredOutput: (isDefault ? s.AI_STRUCTURED_OUTPUT : undefined) ?? ("structuredOutput" in preset ? preset.structuredOutput : undefined),
    reasoningEffort: effort ? effort === "on" : "reasoningEffort" in preset ? preset.reasoningEffort : undefined,
  };
}

/** "anthropic/claude-opus-5-5 -> openai/gpt-5", for the startup log. */
export function describeChain(spec: ProviderSpec): string {
  return [spec, ...(spec.fallbacks ?? [])].map((p) => `${p.provider}/${p.model}`).join(" -> ");
}

/** Warnings worth logging at startup about the chosen providers. */
export function startupWarnings(specs: Record<AiTask, ProviderSpec>): string[] {
  const ollama = TASKS.filter((t) => [specs[t], ...(specs[t].fallbacks ?? [])].some((p) => p.provider === "ollama"));
  if (!ollama.length) return [];
  return [
    `The ${ollama.join(", ")} task${ollama.length > 1 ? "s use" : " uses"} Ollama. Ollama cuts prompts longer than its context window ` +
      "without an error (often only a few thousand tokens by default), so large diffs would be reviewed only in part. " +
      "Raise it: start Ollama with OLLAMA_CONTEXT_LENGTH=32768 (or more), or set num_ctx in the model's Modelfile.",
  ];
}

export function createProvider(spec: ProviderSpec, onWarning?: (message: string) => void): AiProvider {
  const preset: ProviderPreset = PRESETS[spec.provider];
  switch (preset.adapter) {
    case "anthropic":
      return new AnthropicProvider({ model: spec.model, apiKey: spec.apiKey, baseURL: spec.baseURL, maxRetries: spec.maxRetries });
    case "openai-compatible":
      return new OpenAiCompatibleProvider({
        provider: spec.provider,
        model: spec.model,
        // Local servers (Ollama, vLLM) usually need no key, but the SDK wants a value.
        apiKey: spec.apiKey ?? "not-needed",
        baseURL: spec.baseURL,
        structuredOutput: spec.structuredOutput ?? "json_schema",
        reasoningEffort: spec.reasoningEffort ?? false,
        maxRetries: spec.maxRetries,
        onWarning,
      });
  }
}

/**
 * One provider per task; tasks with identical settings share an instance. A task with fallbacks
 * gets a FallbackProvider; every task shares one cooldown record, so a quota hit by one task
 * makes the others skip that provider too.
 */
export function createAiClients(
  s: AiSettings,
  env: NodeJS.ProcessEnv,
  onWarning?: (message: string) => void,
  cooldowns = new Cooldowns(),
): AiClients {
  const specs = resolveSpecs(s, env);
  const single = new Map<string, AiProvider>();
  const build = (spec: ProviderSpec) => {
    const key = JSON.stringify(spec);
    if (!single.has(key)) single.set(key, createProvider(spec, onWarning));
    return { provider: single.get(key)!, key: quotaKey(spec) };
  };
  const shared = new Map<string, AiProvider>();
  const out = {} as AiClients;
  for (const task of TASKS) {
    const spec = specs[task];
    const key = JSON.stringify(spec);
    if (!shared.has(key)) {
      if (!spec.fallbacks?.length) {
        shared.set(key, build(spec).provider);
      } else {
        // Fail over quickly: one SDK retry for a blip, then the next provider. The job's own retries come on top.
        const chain = [spec, ...spec.fallbacks].map((p) => build({ ...p, fallbacks: undefined, maxRetries: p.maxRetries ?? 1 }));
        shared.set(key, new FallbackProvider(chain, { cooldowns, cooldownMs: (s.AI_FALLBACK_COOLDOWN_SECONDS ?? 300) * 1000, onFallback: onWarning }));
      }
    }
    out[task] = shared.get(key)!;
  }
  return out;
}

/** Same provider, address, key and model = same quota. The key is hashed so it never shows up in logs. */
function quotaKey(spec: ProviderSpec): string {
  const key = spec.apiKey ? createHash("sha256").update(spec.apiKey).digest("hex").slice(0, 12) : "";
  return [spec.provider, spec.baseURL ?? "", key, spec.model].join("|");
}
