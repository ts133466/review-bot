/**
 * Optional per-repository settings in `.gitlab-bot.yml`.
 *
 * Read from the MR's *target* branch, never the source branch, so an MR can't
 * switch its own review off or slip in instructions for the reviewer.
 */
import { parse } from "yaml";
import { z } from "zod";
import { EFFORTS } from "./ai/index.js";
import type { GitLabClient } from "./gitlab/client.js";

export const CONFIG_FILE = ".gitlab-bot.yml";

export const IMPORTANCE = ["critical", "high", "normal", "low"] as const;
export type Importance = (typeof IMPORTANCE)[number];
const SEVERITY = z.enum(["critical", "major", "minor", "nit"]);

/**
 * A part of the codebase that matters more (or less) than the rest, e.g. payments or generated code.
 * Rules steer how hard the reviewer looks, what it is told, and which findings become comments.
 */
const ReviewRuleSchema = z.object({
  /** Shown to the reviewer and in the summary, e.g. "Payments". */
  name: z.string().min(1).max(80),
  /** Files the rule covers (glob, like `ignore`). */
  paths: z.array(z.string().min(1)).min(1),
  /**
   * critical / high: reviewed first and more thoroughly, raise the review effort, and are never the
   * files dropped when an MR is too large. low: only serious problems are reported. Default normal.
   */
  importance: z.enum(IMPORTANCE).default("normal"),
  /** What the reviewer should check in these files, e.g. "Amounts are integer cents; rounding changes need a test." */
  instructions: z.string().max(2000).default(""),
  /** Lowest severity that gets an inline comment in these files (overrides review.min_severity). */
  min_severity: SEVERITY.optional(),
});
export type ReviewRule = z.infer<typeof ReviewRuleSchema>;

export const DEFAULT_E2E_JOBS = ["*e2e*", "*playwright*", "*selenium*", "*end-to-end*"];

const RepoConfigSchema = z.object({
  review: z
    .object({
      enabled: z.boolean().default(true),
      /** Extra glob patterns to skip, on top of the built-in ones (lock files, build output, images). */
      ignore: z.array(z.string()).default([]),
      /** Team conventions for the reviewer, e.g. "We use NestJS; flag raw SQL outside repositories/". */
      instructions: z.string().max(4000).default(""),
      /** Lowest severity that gets an inline comment. */
      min_severity: SEVERITY.default("minor"),
      /**
       * Review effort: "auto" picks it per MR from its size and the importance of what it touches;
       * low...max fixes it. Unset = the bot's REVIEW_EFFORT. Kept within the bot's REVIEW_EFFORT_MIN/MAX.
       */
      effort: z.enum(["auto", ...EFFORTS]).optional(),
      /** Importance and review instructions for parts of the codebase. The first rules listed win ties. */
      rules: z.array(ReviewRuleSchema).max(50).default([]),
    })
    .default({ enabled: true, ignore: [], instructions: "", min_severity: "minor", rules: [] }),
  e2e: z
    .object({
      enabled: z.boolean().default(true),
      /** CI job names (glob, case-insensitive) that run e2e tests. Also matched against JUnit suite names. */
      jobs: z.array(z.string()).min(1).default(DEFAULT_E2E_JOBS),
      /** Start e2e jobs defined with `when: manual` automatically on MR pipelines. */
      run_manual_jobs: z.boolean().default(false),
      /** Ask the AI to explain failures (false = results table only, nothing sent to the AI). */
      explain_failures: z.boolean().default(true),
      /** Context for explaining failures, e.g. "Tests run against shared staging; 502s from auth are infra." */
      instructions: z.string().max(4000).default(""),
    })
    .default({ enabled: true, jobs: DEFAULT_E2E_JOBS, run_manual_jobs: false, explain_failures: true, instructions: "" }),
  post_merge: z
    .object({
      enabled: z.boolean().default(true),
      /** Write a release-note entry for each merged MR (sends the MR's title, description and diff to the AI provider). */
      changelog: z.boolean().default(true),
      /** Report the default-branch pipeline and its deployments on the merged MR. */
      pipeline_report: z.boolean().default(true),
      /** Environments to stop after merge. `{slug}` is the source branch as CI_COMMIT_REF_SLUG, e.g. "review/{slug}". */
      stop_environments: z.array(z.string()).default([]),
      /** Audience and tone for release-note entries, e.g. "Written for bank operations staff, not developers." */
      instructions: z.string().max(4000).default(""),
    })
    .default({ enabled: true, changelog: true, pipeline_report: true, stop_environments: [], instructions: "" }),
  release_notes: z
    .object({
      /** Create or update the GitLab Release for new tags. Off by default: releases are visible to everyone with access. */
      enabled: z.boolean().default(false),
      /** Tags that get release notes (glob). */
      tags: z.array(z.string()).default(["v*"]),
    })
    .default({ enabled: false, tags: ["v*"] }),
});

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export async function loadRepoConfig(
  gitlab: GitLabClient,
  projectId: number,
  targetBranch: string,
): Promise<{ config: RepoConfig; warning?: string }> {
  const raw = await gitlab.getRawFile(projectId, CONFIG_FILE, targetBranch);
  if (raw === null) return { config: RepoConfigSchema.parse({}) };
  let doc: unknown;
  try {
    doc = parse(raw) ?? {};
  } catch {
    return { config: RepoConfigSchema.parse({}), warning: `\`${CONFIG_FILE}\` is not valid YAML, defaults used.` };
  }
  // A mistake in one rule drops that rule only, not the rest of the file.
  const ruleWarning = dropInvalidRules(doc);
  const parsed = RepoConfigSchema.safeParse(doc);
  if (parsed.success) return { config: parsed.data, ...(ruleWarning ? { warning: ruleWarning } : {}) };
  return {
    config: RepoConfigSchema.parse({}),
    warning: `\`${CONFIG_FILE}\` is invalid, defaults used: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
  };
}

/** Removes invalid entries from review.rules in place, and describes what was dropped. */
function dropInvalidRules(doc: unknown): string | undefined {
  const review = doc && typeof doc === "object" ? (doc as Record<string, unknown>).review : undefined;
  if (!review || typeof review !== "object" || !("rules" in review)) return undefined;
  const r = review as Record<string, unknown>;
  if (!Array.isArray(r.rules)) {
    delete r.rules;
    return `\`${CONFIG_FILE}\`: review.rules must be a list; rules ignored.`;
  }
  const problems: string[] = [];
  r.rules = r.rules.filter((rule, i) => {
    const res = ReviewRuleSchema.safeParse(rule);
    if (res.success) return true;
    const name = rule && typeof rule === "object" && typeof (rule as { name?: unknown }).name === "string" ? ` "${(rule as { name: string }).name.slice(0, 80)}"` : "";
    problems.push(`rule ${i + 1}${name} (${res.error.issues.map((x) => `${x.path.join(".") || "(rule)"}: ${x.message}`).join("; ")})`);
    return false;
  });
  return problems.length ? `\`${CONFIG_FILE}\`: skipped invalid review rules: ${problems.join("; ")}` : undefined;
}
