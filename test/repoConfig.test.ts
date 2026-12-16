import { describe, expect, it, vi } from "vitest";
import { runE2eRun } from "../src/bots/e2e/index.js";
import { runChangelogEdit, runPostMergeMr } from "../src/bots/postmerge/index.js";
import { runReview } from "../src/bots/review/index.js";
import type { BotDeps } from "../src/bots/shared.js";
import type { MergeRequest } from "../src/gitlab/client.js";
import type { Job } from "../src/queue.js";
import { CONFIG_FILE, loadRepoConfig, RepoConfigError } from "../src/repoConfig.js";

const mr: MergeRequest = {
  id: 203, project_id: 7, iid: 3, state: "opened", draft: false, sha: "a".repeat(40),
  title: "Review me", description: "", source_branch: "feature", target_branch: "stable",
  web_url: "", updated_at: "", author: { username: "alice" },
  diff_refs: { base_sha: "b".repeat(40), head_sha: "a".repeat(40), start_sha: "c".repeat(40) },
};
const job: Job = {
  id: 1, kind: "review", project_id: mr.project_id, mr_iid: mr.iid, head_sha: mr.sha, attempts: 1, payload: "{}",
};

/** Only metadata and the config file should be read before the policy check. */
function fixture(raw: string | null, state: MergeRequest["state"] = "opened") {
  const gitlab = {
    getMergeRequest: vi.fn(async () => ({ ...mr, state })),
    getRawFile: vi.fn(async () => raw),
    listMergeRequestDiffs: vi.fn(),
    createMergeRequestPipeline: vi.fn(),
    createNote: vi.fn(),
  };
  const generate = vi.fn();
  const ai = { review: { generate }, changelog: { generate } };
  const deps = { gitlab, ai, config: {} } as unknown as BotDeps;
  const load = () => loadRepoConfig(deps.gitlab, mr.project_id, mr.target_branch);
  return { deps, gitlab, generate, load };
}

describe("target-branch settings", () => {
  it("keeps the defaults when the file is missing", async () => {
    const { config } = await fixture(null).load();
    expect(config.review).toMatchObject({ enabled: true, ignore: [], min_severity: "minor" });
    expect(config.review.allowed_providers).toBeUndefined();
  });

  it("accepts known review providers and keeps defaults for omitted sections", async () => {
    const { config } = await fixture("review:\n  allowed_providers: [ollama, openai-compatible]").load();
    expect(config.review.allowed_providers).toEqual(["ollama", "openai-compatible"]);
    expect(config.e2e.enabled).toBe(true);
  });

  it.each([
    "", "null", "[]", "review: [private-value", "review: {}\nreview: {}",
    "review: {}\n---\nreview: {}", "review: !unknown {}", "review: *missing",
    "!!omap [{review: {enabled: false}}]", "review: !!set {enabled: null}",
    "private-key: private-value", "review: { enable: false }", "review: { enabled: 'false' }",
    "e2e: { explain_failure: false }", "post_merge: { changlogs: false }", "release_notes: { tag: v1 }",
    "review: { allowed_providers: [] }", "review: { allowed_providers: [private-value] }",
    "review: { base_url: 'https://private-value.invalid' }",
  ])("rejects invalid settings without echoing YAML or values (%#)", async (raw) => {
    const result = fixture(raw).load();
    await expect(result).rejects.toBeInstanceOf(RepoConfigError);
    await expect(result).rejects.not.toThrow(/private/);
  });

  it("propagates GitLab read failures instead of loading defaults", async () => {
    const { gitlab, load } = fixture(null);
    const error = new Error("temporary outage");
    gitlab.getRawFile.mockRejectedValueOnce(error);
    await expect(load()).rejects.toBe(error);
  });

  it("stops before review when an unrelated setting is invalid", async () => {
    const { deps, gitlab, generate } = fixture("review:\n  enabled: false\n  ignore: ['finance/**']\ne2e:\n  jobs: []");
    await expect(runReview(job, deps)).rejects.toThrow(/e2e\.jobs/);
    expect(gitlab.getRawFile).toHaveBeenCalledWith(7, CONFIG_FILE, "stable");
    expect(gitlab.listMergeRequestDiffs).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("stops post-merge work before the changelog or cleanup on invalid policy", async () => {
    const { deps, gitlab, generate } = fixture("review: { enable: false }", "merged");
    await expect(runPostMergeMr({ ...job, kind: "postmerge_mr" }, deps)).rejects.toBeInstanceOf(RepoConfigError);
    expect(gitlab.listMergeRequestDiffs).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });

  it("keeps manual retests disabled without starting a pipeline", async () => {
    const { deps, gitlab } = fixture("e2e: { enabled: false }");
    await expect(runE2eRun({ ...job, kind: "e2e_run" }, deps)).resolves.toMatch(/e2e disabled/);
    expect(gitlab.createMergeRequestPipeline).not.toHaveBeenCalled();
    expect(gitlab.createNote).not.toHaveBeenCalled();
  });

  it("rejects invalid policy before a manual retest", async () => {
    const { deps, gitlab } = fixture("e2e: { enable: false }");
    await expect(runE2eRun({ ...job, kind: "e2e_run" }, deps)).rejects.toBeInstanceOf(RepoConfigError);
    expect(gitlab.createMergeRequestPipeline).not.toHaveBeenCalled();
  });

  it.each(["enabled", "changelog"])("disables manual changelog edits when post_merge.%s is false", async (key) => {
    const { deps, gitlab } = fixture(`post_merge: { ${key}: false }`);
    const edit: Job = { ...job, kind: "changelog_edit", payload: JSON.stringify({ args: "skip" }) };
    await expect(runChangelogEdit(edit, deps)).resolves.toMatch(/disabled/);
    expect(gitlab.createNote).not.toHaveBeenCalled();
  });
});
