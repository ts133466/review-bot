/**
 * Known AI providers. To add one that speaks the OpenAI Chat Completions API,
 * add an entry here: nothing else needs to change. A provider with its own API
 * needs an adapter next to anthropic.ts / openaiCompatible.ts and a case in index.ts.
 */
import type { StructuredMode } from "./openaiCompatible.js";

export interface ProviderPreset {
  label: string;
  adapter: "anthropic" | "openai-compatible" | "cli" | "cursor";
  /** API endpoint. Omitted = the SDK's default (Anthropic, OpenAI). */
  baseURL?: string;
  /** Environment variables to read the API key from, first match wins (AI_API_KEY is checked first). */
  apiKeyEnv: string[];
  apiKeyRequired: boolean;
  /** Used when no model is configured. Left out where model names change often: then AI_MODEL is required. */
  defaultModel?: string;
  structuredOutput?: StructuredMode;
  /** Send `reasoning_effort` (only models with adjustable reasoning accept it). */
  reasoningEffort?: boolean;
  /** Example model, for error messages and docs. Check the provider's current model list. */
  exampleModel: string;
}

export const PRESETS = {
  codex: {
    label: "Codex CLI (ChatGPT login)",
    adapter: "cli",
    apiKeyEnv: [],
    apiKeyRequired: false,
    defaultModel: "default",
    exampleModel: "default",
  },
  "claude-code": {
    label: "Claude Code CLI",
    adapter: "cli",
    apiKeyEnv: [],
    apiKeyRequired: false,
    defaultModel: "sonnet",
    exampleModel: "sonnet",
  },
  cursor: {
    label: "Cursor Agent SDK",
    adapter: "cursor",
    apiKeyEnv: ["CURSOR_API_KEY"],
    apiKeyRequired: true,
    defaultModel: "composer-2",
    exampleModel: "composer-2",
  },
  anthropic: {
    label: "Anthropic Claude",
    adapter: "anthropic",
    apiKeyEnv: ["ANTHROPIC_API_KEY"],
    apiKeyRequired: false, // the SDK can also use an `ant auth login` profile
    defaultModel: "claude-opus-5-5",
    exampleModel: "claude-opus-5-5",
  },
  openai: {
    label: "OpenAI (ChatGPT models)",
    adapter: "openai-compatible",
    apiKeyEnv: ["OPENAI_API_KEY"],
    apiKeyRequired: true,
    structuredOutput: "json_schema",
    reasoningEffort: true,
    exampleModel: "gpt-5",
  },
  xai: {
    label: "xAI Grok",
    adapter: "openai-compatible",
    baseURL: "https://api.x.ai/v1",
    apiKeyEnv: ["XAI_API_KEY"],
    apiKeyRequired: true,
    structuredOutput: "json_schema",
    reasoningEffort: false,
    exampleModel: "grok-4",
  },
  gemini: {
    label: "Google Gemini (OpenAI-compatible endpoint)",
    adapter: "openai-compatible",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    apiKeyEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    apiKeyRequired: true,
    structuredOutput: "json_schema",
    reasoningEffort: false,
    exampleModel: "gemini-2.5-pro",
  },
  openrouter: {
    label: "OpenRouter (many providers behind one key)",
    adapter: "openai-compatible",
    baseURL: "https://openrouter.ai/api/v1",
    apiKeyEnv: ["OPENROUTER_API_KEY"],
    apiKeyRequired: true,
    structuredOutput: "json_schema",
    reasoningEffort: false,
    exampleModel: "openai/gpt-5",
  },
  ollama: {
    label: "Ollama (models on your own machine)",
    adapter: "openai-compatible",
    baseURL: "http://localhost:11434/v1",
    apiKeyEnv: [],
    apiKeyRequired: false,
    structuredOutput: "json_schema",
    reasoningEffort: false,
    exampleModel: "qwen2.5-coder:32b",
  },
  "openai-compatible": {
    label: "Any other OpenAI-compatible API (vLLM, LM Studio, Azure OpenAI, ...)",
    adapter: "openai-compatible",
    apiKeyEnv: [],
    apiKeyRequired: false,
    structuredOutput: "json_schema",
    reasoningEffort: false,
    exampleModel: "your-model-name",
  },
} as const satisfies Record<string, ProviderPreset>;

export type ProviderName = keyof typeof PRESETS;
export const PROVIDER_NAMES = Object.keys(PRESETS) as [ProviderName, ...ProviderName[]];
