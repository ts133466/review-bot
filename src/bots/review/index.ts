import type { Job } from "../../queue.js";
import { loadRepoConfig } from "../../repoConfig.js";
import { assessComplexity, chooseEffort, describeComplexity } from "./complexity.js";
import { DEFAULT_IGNORE, selectDiffs } from "./diff.js";
import { reviewWithAi } from "./llm.js";
import { compileRules, touchedRules } from "./rules.js";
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
  const rules = compileRules(repo.review.rules);
  // Critical files claim the size budget first, so a huge MR never leaves out the code that matters most.
  const { files, skipped } = selectDiffs(diffs, [...DEFAULT_IGNORE, ...repo.review.ignore], config.REVIEW_MAX_DIFF_CHARS, rules.priority);

  if (files.length === 0) {
    await postNotice(gitlab, mr, deps.botUsername, `Nothing to review in \`${mr.sha.slice(0, 8)}\`: every changed file was skipped (${skipped.length}).`);
    return "no reviewable files";
  }

  const complexity = assessComplexity(files, rules);
  const { effort, source } = chooseEffort(complexity, {
    bot: config.REVIEW_EFFORT,
    repo: repo.review.effort,
    min: config.REVIEW_EFFORT_MIN,
    max: config.REVIEW_EFFORT_MAX,
  });
  const touched = touchedRules(repo.review.rules, rules, files.map((f) => f.newPath));
  log.info(
    { project: mr.project_id, mr: mr.iid, files: files.length, skipped: skipped.length, complexity: complexity.level, score: complexity.score, effort, effortFrom: source, rules: touched.map((t) => t.rule.name) },
    "reviewing MR",
  );
  const { review, usage, model, provider, fallbacks } = await reviewWithAi(deps.ai.review, mr, files, repo.review.instructions, effort, {
    compiled: rules,
    touched,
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
    rules,
    maxComments: config.REVIEW_MAX_COMMENTS,
    model,
    provider,
    fallbacks,
    scope: `${describeComplexity(complexity)} · effort **${effort}**${source === "auto" ? " (auto)" : ` (${source})`}`,
    configWarning: warning,
  });
  log.info(
    { project: mr.project_id, mr: mr.iid, ...result, provider: provider ?? deps.ai.review.provider, model, fallbacks, effort, tokens: usage },
    "review posted",
  );
  return undefined;
}
