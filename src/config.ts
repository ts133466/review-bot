import { z } from "zod";

const csv = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []));

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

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

  /** Claude model used for reviews. */
  REVIEW_MODEL: z.string().default("claude-opus-5-5"),
  REVIEW_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
  /** Review draft MRs too (default: wait until marked ready). */
  REVIEW_DRAFTS: bool(false),
  /** Rough cap on diff characters sent to Claude per MR; files past this are listed as "not reviewed". */
  REVIEW_MAX_DIFF_CHARS: z.coerce.number().int().default(400_000),
  /** Max inline comments per review run. */
  REVIEW_MAX_COMMENTS: z.coerce.number().int().default(20),

  /** Claude effort for explaining e2e failures. */
  E2E_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
  /** Characters kept from the end of each failed e2e job's log. */
  E2E_MAX_LOG_CHARS: z.coerce.number().int().default(20_000),
  /** Failures analysed in detail per pipeline; the rest are listed without analysis. */
  E2E_MAX_FAILURES: z.coerce.number().int().default(15),
  /** Diff characters given to Claude as context when explaining failures. */
  E2E_MAX_DIFF_CHARS: z.coerce.number().int().default(150_000),

  /** Claude effort for writing release-note entries (a short summary: low is enough). */
  CHANGELOG_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("low"),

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
