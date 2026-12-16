import { createHash } from "node:crypto";
import { z } from "zod";
import type { Job } from "../../queue.js";
import type { MergeRequest } from "../../gitlab/client.js";
import { loadRepoConfig } from "../../repoConfig.js";
import { DEFAULT_IGNORE, selectDiffs } from "./diff.js";
import { EFFORTS } from "../../ai/types.js";
import { ReviewSchema } from "./llm.js";
import { planReview } from "./plan.js";
import { generateReview, reviewDestinations } from "./router.js";
import { postReview, skippedFiles, SUMMARY_MARKER } from "./post.js";
import { parsePayload, upsertBotNote, type BotDeps } from "../shared.js";

export type ReviewDeps = BotDeps;

// Lives only for this worker attempt. Failed publications must check the same
// snapshot as successful ones, even for manual jobs without a webhook SHA.
type ReviewJob = Job & { snapshot?: MergeRequest };

export class DiffPending extends Error {
  constructor() {
    super("GitLab has not prepared a stable diff for this revision yet.");
  }
}

export class Superseded extends Error {}

function manual(job: Job): boolean {
  return parsePayload<{ manual: boolean }>(job.payload).manual === true;
}

function ineligible(job: Job, deps: BotDeps, mr: MergeRequest): string | undefined {
  if (mr.state !== "opened") return `MR is ${mr.state}`;
  if (mr.draft && !deps.config.REVIEW_DRAFTS && !manual(job)) return "draft MR";
  if (!manual(job) && ((job.head_sha && job.head_sha !== mr.sha) ||
      (job.target_branch && job.target_branch !== mr.target_branch))) return "superseded review";
}

function ready(mr: MergeRequest) {
  const refs = mr.diff_refs;
  return !!(refs?.base_sha && refs.start_sha && refs.head_sha && refs.head_sha === mr.sha);
}

// Called immediately before every publication, including after listing notes.
export async function assertCurrent(job: ReviewJob, deps: BotDeps, failure = false): Promise<void> {
  const latest = await deps.gitlab.getMergeRequest(job.project_id, job.mr_iid);
  const mr = job.snapshot;
  if (ineligible(job, deps, latest) || (mr && (mr.sha !== latest.sha || mr.target_branch !== latest.target_branch))) {
    throw new Superseded();
  }
  if (!mr) {
    if (!job.head_sha || latest.sha !== job.head_sha) throw new Superseded();
    return;
  }
  if (failure && !ready(mr)) {
    if (ready(latest)) throw new Superseded();
    return;
  }
  if (!ready(latest) || latest.diff_refs?.base_sha !== mr.diff_refs?.base_sha ||
      latest.diff_refs?.start_sha !== mr.diff_refs?.start_sha) throw new DiffPending();
}

const Checkpoint = z.object({
  key: z.string(),
  review: ReviewSchema,
  model: z.string(),
  provider: z.string(),
  backup: z.boolean(),
  effectiveEffort: z.enum(EFFORTS).nullable(),
  diffBudget: z.number().int().positive(),
  usage: z.object({ input: z.number(), output: z.number() }),
});

/** Returns a reason string when the job was skipped, undefined when a review was posted. */
export async function runReview(job: ReviewJob, deps: ReviewDeps): Promise<string | undefined> {
  const { config, gitlab, log } = deps;
  const mr = await gitlab.getMergeRequest(job.project_id, job.mr_iid);
  job.snapshot = mr;
  const skip = ineligible(job, deps, mr);
  if (skip) return skip;
  const { config: repo } = await loadRepoConfig(gitlab, mr.project_id, mr.target_branch);
  if (!repo.review.enabled) return "review disabled in .gitlab-bot.yml";
  if (!ready(mr)) throw new DiffPending();

  const diffs = await gitlab.listMergeRequestDiffs(mr.project_id, mr.iid);
  const ignore = [...DEFAULT_IGNORE, ...repo.review.ignore];
  const plan = planReview(diffs, ignore, config);
  // A fallback may have a smaller window. Publish the same selection the answering model saw.
  let selectedBudget = config.REVIEW_MAX_DIFF_CHARS;
  let selected = selectDiffs(plan.ordered, ignore, selectedBudget);
  const selection = (budget: number) => {
    if (budget !== selectedBudget) {
      selected = selectDiffs(plan.ordered, ignore, budget);
      selectedBudget = budget;
    }
    return selected;
  };
  const checkVersion = () => assertCurrent(job, deps);
  if (selected.files.length === 0) {
    const { skipped } = selected;
    const notice = `### 🤖 AI review\n\nNo files reviewed in \`${mr.sha.slice(0, 8)}\`. ` +
      (skipped.length ? `All ${skipped.length} files were skipped.\n\n${skippedFiles(skipped)}` : "GitLab returned no changes.");
    await upsertBotNote(gitlab, mr, deps.botUsername, SUMMARY_MARKER, notice, checkVersion);
    return "no reviewable files";
  }

  const candidates = reviewDestinations(deps, mr.project_id, plan.profile, repo.review);
  // Match the exact input and routing policy without persisting prompts or credentials.
  const hash = createHash("sha256").update(JSON.stringify([
    "review-v2", mr.sha, mr.diff_refs, mr.source_branch, mr.target_branch, mr.title, mr.description,
    repo.review, plan.profile, plan.effort,
    candidates.map(c => [c.client.provider, c.client.model, c.backup, c.diffBudget, c.maxOutputTokens]),
  ]));
  // A narrower fallback window can skip one large file and admit a different small one.
  // Include the full inventory, hashing one file at a time to bound temporary memory.
  for (const diff of plan.ordered) hash.update(JSON.stringify(diff));
  const key = hash.digest("hex");
  const saved = job.review_result ? Checkpoint.safeParse(JSON.parse(job.review_result)).data : undefined;
  let result = saved?.key === key ? saved : undefined;
  if (!result) {
    log.info({ project: mr.project_id, mr: mr.iid, files: plan.eligibleFiles, lines: plan.changedLines,
      profile: plan.profile, reason: plan.reason, effort: plan.effort }, "reviewing MR");
    const output = await generateReview(deps, {
      job, mr, plan, instructions: repo.review.instructions, candidates, selection, checkVersion,
    });
    result = Checkpoint.parse({ key, ...output });
    deps.db.prepare("UPDATE jobs SET review_result = ? WHERE id = ?").run(JSON.stringify(result), job.id);
  }

  const { files, skipped } = selection(result.diffBudget);
  const route = { provider: result.provider, model: result.model, profile: plan.profile, reason: plan.reason,
    effort: result.effectiveEffort, backup: result.backup };
  const posted = await postReview({
    gitlab, db: deps.db, jobId: job.id, mr, botUsername: deps.botUsername, review: result.review, files, skipped,
    minSeverity: repo.review.min_severity, maxComments: config.REVIEW_MAX_COMMENTS, route, beforeWrite: checkVersion,
  });
  log.info({ project: mr.project_id, mr: mr.iid, ...posted, ...route, files: files.length, skipped: skipped.length,
    tokens: result.usage, reused: saved?.key === key }, "review posted");
}
