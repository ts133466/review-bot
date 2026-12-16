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
 */
import { AnthropicProvider } from "./anthropic.js";
import { CliProvider } from "./cli.js";
import { CursorProvider } from "./cursor.js";
import { OpenAiCompatibleProvider, type StructuredMode } from "./openaiCompatible.js";
import { PRESETS, type ProviderName, type ProviderPreset } from "./presets.js";
import { AiError, type AiProvider } from "./types.js";
import type { Config } from "../config.js";

export * from "./types.js";
export { PRESETS, PROVIDER_NAMES, type ProviderName } from "./presets.js";

export const TASKS = ["review", "e2e", "changelog"] as const;
export type AiTask = (typeof TASKS)[number];
export interface ReviewDestination {
  client: AiProvider;
  projects?: number[];
  maxDiffChars?: number;
  maxOutputTokens?: number;
}
export type AiClients = Record<AiTask, AiProvider> & {
  reviewRoutes?: Record<"simple" | "standard" | "deep", ReviewDestination[]>;
};

/** Everything needed to build one provider. */
export interface ProviderSpec {
  provider: ProviderName;
  model: string;
  apiKey?: string;
  baseURL?: string;
  structuredOutput?: StructuredMode;
  reasoningEffort?: boolean;
  maxRetries?: number;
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
};

export type AiSettings = TaskSettings & {
  BOT_REVIEW_ONLY?: boolean;
  AI_PROVIDER: ProviderName;
  AI_MODEL?: string;
  AI_API_KEY?: string;
  AI_BASE_URL?: string;
  AI_STRUCTURED_OUTPUT?: StructuredMode;
  AI_REASONING_EFFORT?: "on" | "off";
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
    // Disabled tasks share the review client and never require extra credentials.
    const P = TASK_PREFIX[s.BOT_REVIEW_ONLY ? "review" : task];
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
    // Catch a stale Claude name when switching to a provider such as OpenAI.
    if (incompatibleModel(provider, model)) {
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
    if (preset.adapter === "cli" && apiKey) {
      throw new AiError(`${preset.label} authenticates in its own container. Remove the API key override.`, "config", false);
    }
    if ((preset.adapter === "cli" || preset.adapter === "cursor") && baseURL) {
      throw new AiError(`${preset.label} does not accept a custom endpoint.`, "config", false);
    }
    specs[task] = {
      provider,
      model,
      apiKey,
      baseURL,
      structuredOutput:
        s[`${P}_STRUCTURED_OUTPUT`] ?? fromDefault(s.AI_STRUCTURED_OUTPUT) ?? ("structuredOutput" in preset ? preset.structuredOutput : undefined),
      reasoningEffort: effort ? effort === "on" : "reasoningEffort" in preset ? preset.reasoningEffort : undefined,
    };
    modelSource[task] = source;
  }
  return { specs, modelSource };
}

/** Warnings worth logging at startup about the chosen providers. */
export function startupWarnings(specs: Record<AiTask, ProviderSpec>, tasks: readonly AiTask[] = TASKS): string[] {
  const ollama = tasks.filter((t) => specs[t].provider === "ollama");
  if (!ollama.length) return [];
  return [
    `The ${ollama.join(", ")} task${ollama.length > 1 ? "s use" : " uses"} Ollama. Ollama cuts prompts longer than its context window ` +
      "without an error (often only a few thousand tokens by default), so large diffs would be reviewed only in part. " +
      "Raise it: start Ollama with OLLAMA_CONTEXT_LENGTH=32768 (or more), or set num_ctx in the model's Modelfile.",
  ];
}

function incompatibleModel(provider: ProviderName, model: string): boolean {
  if (PRESETS[provider].adapter === "cli" && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) {
    throw new AiError("Invalid CLI model name", "config", false);
  }
  return !["anthropic", "claude-code", "cursor", "openai-compatible"].includes(provider) && /^claude-/i.test(model);
}

export function createProvider(spec: ProviderSpec, onWarning?: (message: string) => void): AiProvider {
  const preset: ProviderPreset = PRESETS[spec.provider];
  switch (preset.adapter) {
    case "cli":
      return new CliProvider(spec.provider === "codex" ? "codex" : "claude-code", spec.model);
    case "cursor":
      if (!spec.apiKey) throw new AiError("Set CURSOR_API_KEY for Cursor", "config", false);
      return new CursorProvider({ model: spec.model, apiKey: spec.apiKey });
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

type RoutingSettings = Partial<Pick<Config,
  "REVIEW_FALLBACKS" | "REVIEW_ADAPTIVE" | "REVIEW_SIMPLE_MODEL" | "REVIEW_STANDARD_MODEL" | "REVIEW_DEEP_MODEL">>;

/** Build and validate the whole chain once. Never borrow the primary's key or URL for a backup. */
export function createAiClients(s: AiSettings & RoutingSettings, env: NodeJS.ProcessEnv, onWarning?: (message: string) => void): AiClients {
  const specs = resolveSpecs(s, env);
  const shared = new Map<string, AiProvider>();
  const client = (spec: ProviderSpec) => {
    const key = JSON.stringify(spec);
    if (!shared.has(key)) shared.set(key, createProvider(spec, onWarning));
    return shared.get(key)!;
  };
  const backups = (s.REVIEW_FALLBACKS ?? []).map((backup, index) => {
    const key = backup.api_key_env ? env[backup.api_key_env] : undefined;
    if (backup.api_key_env && !key) throw new AiError(`Set ${backup.api_key_env} for review backup ${index + 1}`, "config", false);
    const spec = resolveSpecs({
      AI_PROVIDER: backup.provider, AI_MODEL: backup.model, AI_BASE_URL: backup.base_url,
      AI_API_KEY: key, AI_STRUCTURED_OUTPUT: backup.structured_output,
      AI_REASONING_EFFORT: backup.reasoning_effort === undefined ? undefined : backup.reasoning_effort ? "on" : "off",
    }, env).review;
    if (backup.provider === "ollama") onWarning?.("Check the Ollama backup context window and set max_diff_chars to fit.");
    return { spec, backup };
  });
  const route = (tier: "simple" | "standard" | "deep", model?: string): ReviewDestination[] => {
    const primary = { ...specs.review, model: s.REVIEW_ADAPTIVE === false ? specs.review.model : model ?? specs.review.model };
    const choices = [{ spec: primary, backup: undefined }, ...backups.map(({ spec, backup }) => ({
      spec: { ...spec, model: s.REVIEW_ADAPTIVE === false ? spec.model : backup[`${tier}_model`] ?? spec.model }, backup,
    }))];
    const used = new Set<string>();
    return choices.map(({ spec, backup }) => {
      const id = JSON.stringify([spec.provider, spec.baseURL, spec.model]);
      if (used.has(id)) throw new AiError(`Duplicate review destination for ${tier}: ${spec.provider}/${spec.model}`, "config", false);
      used.add(id);
      if (incompatibleModel(spec.provider, spec.model)) {
        throw new AiError(`Invalid ${tier} review model for ${spec.provider}: ${spec.model}`, "config", false);
      }
      return { client: client(spec), projects: backup?.projects, maxDiffChars: backup?.max_diff_chars,
        maxOutputTokens: backup?.max_output_tokens };
    });
  };
  return {
    review: client(specs.review), e2e: client(specs.e2e), changelog: client(specs.changelog),
    reviewRoutes: {
      simple: route("simple", s.REVIEW_SIMPLE_MODEL),
      standard: route("standard", s.REVIEW_STANDARD_MODEL),
      deep: route("deep", s.REVIEW_DEEP_MODEL),
    },
  };
}
