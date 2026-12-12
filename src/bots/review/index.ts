import type { Job } from "../../queue.js";
import { loadRepoConfig } from "../../repoConfig.js";
import { DEFAULT_IGNORE, selectDiffs } from "./diff.js";
import { reviewWithClaude } from "./llm.js";
import { postNotice, postReview } from "./post.js";
import { parsePayload, type BotDeps } from "../shared.js";

export type ReviewDeps = BotDeps;

/** Returns a reason string when the job was skipped, undefined when a review was posted. */
export async function runReview(job: Job, deps: ReviewDeps): Promise<string | undefined> {
  const { config, gitlab, log } = deps;
  const manual = parsePayload<{ manual: boolean }>(job.payload).manual === true;
  const mr = await gitlab.getMergeRequest(job.project_id, job.mr_iid);

  if (mr.state !== "opened") return `MR is ${mr.state}`;
  if (mr.draft && !config.REVIEW_DRAFTS && !manual) return "draft MR";
  if (!manual && job.head_sha && job.head_sha !== mr.sha) return "newer commits pushed; a later job reviews them";
  if (!mr.diff_refs) return "GitLab has not computed the diff yet";

  const { config: repo, warning } = await loadRepoConfig(gitlab, mr.project_id, mr.target_branch);
  if (!repo.review.enabled && !manual) return "review disabled in .gitlab-bot.yml";

  const diffs = await gitlab.listMergeRequestDiffs(mr.project_id, mr.iid);
  const { files, skipped } = selectDiffs(diffs, [...DEFAULT_IGNORE, ...repo.review.ignore], config.REVIEW_MAX_DIFF_CHARS);

  if (files.length === 0) {
    await postNotice(gitlab, mr, deps.botUsername, `Nothing to review in \`${mr.sha.slice(0, 8)}\`: every changed file was skipped (${skipped.length}).`);
    return "no reviewable files";
  }

  log.info({ project: mr.project_id, mr: mr.iid, files: files.length, skipped: skipped.length }, "reviewing MR");
  const { review, usage, model } = await reviewWithClaude(deps.anthropic, mr, files, repo.review.instructions, {
    model: config.REVIEW_MODEL,
    effort: config.REVIEW_EFFORT,
  });

  const result = await postReview({
    gitlab,
    db: deps.db,
    mr,
    botUsername: deps.botUsername,
    review,
    files,
    skipped,
    minSeverity: repo.review.min_severity,
    maxComments: config.REVIEW_MAX_COMMENTS,
    model,
    configWarning: warning,
  });
  log.info({ project: mr.project_id, mr: mr.iid, ...result, tokens: usage }, "review posted");
  return undefined;
}
