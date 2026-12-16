/**
 * Optional per-repository settings in `.gitlab-bot.yml`.
 *
 * Read from the MR's *target* branch, never the source branch, so an MR can't
 * switch its own review off or slip in instructions for the reviewer.
 */
import { parseDocument } from "yaml";
import { z } from "zod";
import { PROVIDER_NAMES } from "./ai/presets.js";
import type { GitLabClient } from "./gitlab/client.js";

export const CONFIG_FILE = ".gitlab-bot.yml";

export const DEFAULT_E2E_JOBS = ["*e2e*", "*playwright*", "*selenium*", "*end-to-end*"];

const RepoConfigSchema = z.strictObject({
  review: z
    .strictObject({
      enabled: z.boolean().default(true),
      /** Restrict review to these server-configured providers, including on failover. */
      allowed_providers: z.array(z.enum(PROVIDER_NAMES)).min(1).optional(),
      /** Extra glob patterns to skip, on top of the built-in ones (lock files, build output, images). */
      ignore: z.array(z.string()).default([]),
      /** Team conventions for the reviewer, e.g. "We use NestJS; flag raw SQL outside repositories/". */
      instructions: z.string().max(4000).default(""),
      /** Lowest severity that gets an inline comment. */
      min_severity: z.enum(["critical", "major", "minor", "nit"]).default("minor"),
    })
    .default({ enabled: true, ignore: [], instructions: "", min_severity: "minor" }),
  e2e: z
    .strictObject({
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
    .strictObject({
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
    .strictObject({
      /** Create or update the GitLab Release for new tags. Off by default: releases are visible to everyone with access. */
      enabled: z.boolean().default(false),
      /** Tags that get release notes (glob). */
      tags: z.array(z.string()).default(["v*"]),
    })
    .default({ enabled: false, tags: ["v*"] }),
});

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

/** Safe to post on an MR. Parser messages can include the original YAML. */
export class RepoConfigError extends Error {
  constructor(path?: string) {
    const location = path ? ` at \`${path}\`` : "";
    super(`Invalid \`${CONFIG_FILE}\`${location}. Fix the file on the target branch and retry.`);
    this.name = "RepoConfigError";
  }
}

export async function loadRepoConfig(
  gitlab: GitLabClient,
  projectId: number,
  targetBranch: string,
): Promise<{ config: RepoConfig }> {
  const raw = await gitlab.getRawFile(projectId, CONFIG_FILE, targetBranch);
  if (raw === null) return { config: RepoConfigSchema.parse({}) };

  // An invalid file may disable AI or exclude sensitive paths. Never replace it with defaults.
  let value: unknown;
  try {
    // Reject special YAML objects such as !!omap, which would look like an empty config to Zod.
    const doc = parseDocument(raw, { stringKeys: true, schema: "core", resolveKnownTags: false });
    value = doc.errors.length || doc.warnings.length ? null : doc.toJS();
  } catch {
    throw new RepoConfigError();
  }
  const parsed = RepoConfigSchema.safeParse(value);
  // Only use schema-defined field paths, never the supplied keys, values or error text.
  if (!parsed.success) throw new RepoConfigError(parsed.error.issues[0]?.path.join("."));
  return { config: parsed.data };
}
