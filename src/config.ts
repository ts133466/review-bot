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

const providerName = opt(z.enum(PROVIDER_NAMES));
const text = opt(z.string());
const url = opt(z.string().url());
const structuredMode = opt(z.enum(STRUCTURED_MODES));
const onOff = opt(z.enum(["on", "off"]));
const modelName = z.string().trim().min(1);
const positive = z.coerce.number().int().positive();

// Operator-owned destinations only. Repository YAML can further restrict this list.
const fallbacks = z.array(z.strictObject({
  provider: z.enum(PROVIDER_NAMES),
  model: modelName,
  simple_model: modelName.optional(),
  standard_model: modelName.optional(),
  deep_model: modelName.optional(),
  api_key_env: z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/).optional(),
  base_url: z.url({ protocol: /^https?$/ }).optional(),
  structured_output: z.enum(STRUCTURED_MODES).optional(),
  reasoning_effort: z.boolean().optional(),
  projects: z.array(z.number().int().positive()).min(1).optional(),
  max_diff_chars: z.number().int().positive().optional(),
  max_output_tokens: z.number().int().positive().optional(),
})).max(5);

/** REVIEW_/E2E_/CHANGELOG_ PROVIDER, MODEL, API_KEY, BASE_URL, STRUCTURED_OUTPUT and REASONING_EFFORT. */
const taskSettings = <P extends "REVIEW" | "E2E" | "CHANGELOG">(p: P) =>
  ({
    [`${p}_PROVIDER`]: providerName,
    [`${p}_MODEL`]: text,
    [`${p}_API_KEY`]: text,
    [`${p}_BASE_URL`]: url,
    [`${p}_STRUCTURED_OUTPUT`]: structuredMode,
    [`${p}_REASONING_EFFORT`]: onOff,
  }) as { [K in `${P}_PROVIDER`]: typeof providerName } & { [K in `${P}_MODEL` | `${P}_API_KEY`]: typeof text } & {
    [K in `${P}_BASE_URL`]: typeof url;
  } & { [K in `${P}_STRUCTURED_OUTPUT`]: typeof structuredMode } & { [K in `${P}_REASONING_EFFORT`]: typeof onOff };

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

  /** Host restrictions apply even to manual commands and jobs queued before a restart. */
  BOT_REVIEW_ONLY: z.stringbool().default(false),
  BOT_ALLOWED_PROJECTS: z.string().transform(s => s.split(",").map(id => id.trim()))
    .pipe(z.array(z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int().positive()))).optional(),

  /** Projects (numeric id or full path like group/app) the poller watches. Empty = poller off. */
  POLL_PROJECTS: csv,
  POLL_INTERVAL_SECONDS: z.coerce.number().int().min(15).default(60),
  /** On the poller's first run, review MRs that are already open (false = only review new activity). */
  POLL_BACKFILL: bool(false),

  // --- AI provider (see src/ai/index.ts) ---
  /** Default provider for every task. See ai/presets.ts for provider names. */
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
  /**
   * Per-task overrides for code review, e2e analysis and release-note entries: provider, model, and the
   * key, address, JSON mode and reasoning-effort switch for that task's provider (fall back to AI_* when
   * the task uses AI_PROVIDER). With AI_MODEL unset and Claude everywhere, REVIEW_MODEL also sets the
   * e2e and changelog model (legacy behaviour).
   */
  ...taskSettings("REVIEW"),
  ...taskSettings("E2E"),
  ...taskSettings("CHANGELOG"),

  REVIEW_EFFORT: effort("high"),
  REVIEW_ADAPTIVE: z.stringbool().default(true),
  REVIEW_SIMPLE_MODEL: opt(modelName),
  REVIEW_STANDARD_MODEL: opt(modelName),
  REVIEW_DEEP_MODEL: opt(modelName),
  REVIEW_SIMPLE_EFFORT: effort("low"),
  REVIEW_STANDARD_EFFORT: effort("medium"),
  REVIEW_DEEP_EFFORT: opt(z.enum(EFFORTS)),
  REVIEW_SENSITIVE_PATHS: csv,
  REVIEW_DEEP_LINES: positive.default(500),
  REVIEW_DEEP_FILES: positive.default(15),
  REVIEW_FALLBACKS: z.string().optional().transform((value, ctx) => {
    if (!value?.trim()) return [];
    try {
      const parsed = fallbacks.safeParse(JSON.parse(value));
      if (parsed.success) return parsed.data;
      ctx.addIssue({ code: "custom", message: `Invalid backup configuration at ${parsed.error.issues[0]?.path.join(".") || "root"}` });
    } catch {
      ctx.addIssue({ code: "custom", message: "Expected a JSON array of provider configurations" });
    }
    return z.NEVER;
  }),
  REVIEW_ATTEMPT_TIMEOUT_MS: positive.max(3_600_000).default(120_000),
  REVIEW_TOTAL_TIMEOUT_MS: positive.max(3_600_000).default(300_000),
  REVIEW_COOLDOWN_MS: z.coerce.number().int().min(0).max(3_600_000).default(30_000),
  REVIEW_MAX_REQUESTS: positive.max(100).default(6),
  REVIEW_MAX_OUTPUT_TOKENS: positive.default(8192),
  /** Review draft MRs too (default: wait until marked ready). */
  REVIEW_DRAFTS: bool(false),
  /** Rough cap on diff characters sent to the AI per MR; files past this are listed as "not reviewed". */
  REVIEW_MAX_DIFF_CHARS: positive.default(400_000),
  /** Max inline comments per review run. */
  REVIEW_MAX_COMMENTS: z.coerce.number().int().nonnegative().default(20),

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
