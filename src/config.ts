import { z } from "zod";
import { EFFORTS, PROVIDER_NAMES } from "./ai/index.js";
import { STRUCTURED_MODES } from "./ai/openaiCompatible.js";

const csv = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []));

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

/** Unset and empty both mean "not set". */
const opt = <T extends z.ZodType>(t: T) => z.preprocess((v) => (v === "" ? undefined : v), t.optional());
const effort = (def: (typeof EFFORTS)[number]) => z.enum(EFFORTS).default(def);

const EnvSchema = z.object({
  PORT: z.coerce.number().int().default(8080),
  LOG_LEVEL: z.string().default("info"),
  DATABASE_PATH: z.string().default("./data/bots.db"),

  /** Base URL of your GitLab, e.g. https://gitlab.company.local */
  GITLAB_URL: z.string().url().transform((u) => u.replace(/\/+$/, "")),
  /** Token of the bot identity (project/group access token or a dedicated bot user's PAT), scope `api`. */
  GITLAB_TOKEN: z.string().min(1),
  /** Secret you type into the webhook's "Secret token" field in GitLab. */
  GITLAB_WEBHOOK_SECRET: z.string().min(16, "use at least 16 random characters"),

  /** Projects (numeric id or full path like group/app) the poller watches. Empty = poller off. */
  POLL_PROJECTS: csv,
  POLL_INTERVAL_SECONDS: z.coerce.number().int().min(15).default(60),
  /** On the poller's first run, review MRs that are already open (false = only review new activity). */
  POLL_BACKFILL: bool(false),

  // --- AI provider (see src/ai/index.ts) ---
  /** Default provider for every task: anthropic, openai, xai, gemini, openrouter, ollama, openai-compatible. */
  AI_PROVIDER: z.preprocess((v) => (v === "" ? undefined : v), z.enum(PROVIDER_NAMES).default("anthropic")),
  /** Default model. Optional for anthropic (claude-opus-5-5); required for the others. */
  AI_MODEL: opt(z.string()),
  /** API key for AI_PROVIDER, if you'd rather not use its usual variable (OPENAI_API_KEY, XAI_API_KEY, ...). */
  AI_API_KEY: opt(z.string()),
  /** API address for AI_PROVIDER, e.g. an Azure OpenAI or vLLM endpoint. Presets fill this in. */
  AI_BASE_URL: opt(z.string().url()),
  /** How AI_PROVIDER returns JSON. Presets choose; set it if your server only supports a simpler mode. */
  AI_STRUCTURED_OUTPUT: opt(z.enum(STRUCTURED_MODES)),
  /** Send the effort settings to AI_PROVIDER as `reasoning_effort` (OpenAI-compatible APIs only). */
  AI_REASONING_EFFORT: opt(z.enum(["on", "off"])),
  /** Per-task overrides: provider and model for code review, e2e analysis and release-note entries. */
  REVIEW_PROVIDER: opt(z.enum(PROVIDER_NAMES)),
  REVIEW_MODEL: opt(z.string()),
  E2E_PROVIDER: opt(z.enum(PROVIDER_NAMES)),
  E2E_MODEL: opt(z.string()),
  CHANGELOG_PROVIDER: opt(z.enum(PROVIDER_NAMES)),
  CHANGELOG_MODEL: opt(z.string()),

  REVIEW_EFFORT: effort("high"),
  /** Review draft MRs too (default: wait until marked ready). */
  REVIEW_DRAFTS: bool(false),
  /** Rough cap on diff characters sent to the AI per MR; files past this are listed as "not reviewed". */
  REVIEW_MAX_DIFF_CHARS: z.coerce.number().int().default(400_000),
  /** Max inline comments per review run. */
  REVIEW_MAX_COMMENTS: z.coerce.number().int().default(20),

  /** Effort for explaining e2e failures. */
  E2E_EFFORT: effort("high"),
  /** Characters kept from the end of each failed e2e job's log. */
  E2E_MAX_LOG_CHARS: z.coerce.number().int().default(20_000),
  /** Failures analysed in detail per pipeline; the rest are listed without analysis. */
  E2E_MAX_FAILURES: z.coerce.number().int().default(15),
  /** Diff characters given to the AI as context when explaining failures. */
  E2E_MAX_DIFF_CHARS: z.coerce.number().int().default(150_000),

  /** Effort for writing release-note entries (a short summary: low is enough). */
  CHANGELOG_EFFORT: effort("low"),

  WORKER_CONCURRENCY: z.coerce.number().int().min(1).default(2),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
