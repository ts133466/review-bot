import { AiError, type AiProvider, type ReviewDestination } from "../../ai/index.js";
import type { MergeRequest } from "../../gitlab/client.js";
import type { Job } from "../../queue.js";
import type { RepoConfig } from "../../repoConfig.js";
import type { BotDeps } from "../shared.js";
import type { SelectedDiffs } from "./diff.js";
import { reviewWithAi } from "./llm.js";
import type { ReviewPlan } from "./plan.js";

// Clients are shared across MRs. Never key cooldowns by a user's MR text or a secret.
const unavailableUntil = new WeakMap<AiProvider, number>();

export class ReviewInputTooLarge extends Error {
  constructor() {
    super("No eligible file fits the approved providers’ review windows. Split the change or increase the diff budget.");
  }
}

export class ReviewBudgetExceeded extends Error {
  constructor() {
    super("The review reached its time or request limit. Check the review budget or split the change.");
  }
}

export function reviewDestinations(
  deps: BotDeps, project: number, profile: ReviewPlan["profile"], policy: RepoConfig["review"],
) {
  const routes: ReviewDestination[] = deps.ai.reviewRoutes?.[profile] ?? [{ client: deps.ai.review }];
  const allowed = new Set<string>(policy.allowed_providers);
  const candidates = routes.map(({ client, projects, maxDiffChars, maxOutputTokens }, index) => ({
    client, projects, backup: index > 0,
    diffBudget: Math.min(maxDiffChars ?? Infinity, deps.config.REVIEW_MAX_DIFF_CHARS),
    maxOutputTokens: Math.min(maxOutputTokens ?? Infinity, deps.config.REVIEW_MAX_OUTPUT_TOKENS),
  })).filter(({ client, projects }) =>
    (!projects || projects.includes(project)) && (!policy.allowed_providers || allowed.has(client.provider)));
  if (!candidates.length) throw new AiError("No permitted review provider", "config", false);
  return candidates;
}

interface GenerationInput {
  job: Job;
  mr: MergeRequest;
  plan: ReviewPlan;
  instructions: string;
  candidates: ReturnType<typeof reviewDestinations>;
  selection: (budget: number) => SelectedDiffs;
  checkVersion: () => Promise<void>;
}

export async function generateReview(deps: BotDeps, input: GenerationInput) {
  const { job, mr, plan, instructions, candidates, selection, checkVersion } = input;
  const { config, db, log } = deps;
  const budget = db.prepare("SELECT review_requests, review_ms FROM jobs WHERE id = ?").get(job.id) as
    { review_requests: number; review_ms: number };
  // Reserve before sending so even a process restart can't reset the request counter.
  const beforeRequest = () => {
    if (budget.review_requests >= config.REVIEW_MAX_REQUESTS) throw new ReviewBudgetExceeded();
    db.prepare("UPDATE jobs SET review_requests = review_requests + 1 WHERE id = ?").run(job.id);
    budget.review_requests++;
  };
  let earliestRetry = Infinity;
  for (const { client, backup, diffBudget, maxOutputTokens } of candidates) {
    const until = unavailableUntil.get(client) ?? 0;
    if (until > Date.now()) {
      earliestRetry = Math.min(earliestRetry, until);
      continue;
    }
    const { files } = selection(diffBudget);
    if (!files.length) continue; // A smaller backup window might not fit a single file.
    const remaining = config.REVIEW_TOTAL_TIMEOUT_MS - budget.review_ms;
    if (remaining <= 0 || budget.review_requests >= config.REVIEW_MAX_REQUESTS) throw new ReviewBudgetExceeded();

    // A primary may have stalled for minutes. Never send the old diff to a
    // second destination after a push, close or target change.
    await checkVersion();
    // Reserve the whole attempt so a killed worker cannot reset its time budget.
    const limit = Math.min(config.REVIEW_ATTEMPT_TIMEOUT_MS, remaining);
    db.prepare("UPDATE jobs SET review_ms = review_ms + ? WHERE id = ?").run(limit, job.id);
    const start = performance.now();
    const signal = AbortSignal.timeout(limit);
    try {
      const result = await reviewWithAi(client, mr, files, instructions, plan.effort, { signal, maxOutputTokens, beforeRequest });
      signal.throwIfAborted();
      return { ...result, provider: client.provider, backup, diffBudget };
    } catch (e) {
      const error = signal.aborted ? new AiError("Review timed out", "api", true, 408) : e;
      // Never route a refusal, authorization failure, schema error or bad input to another provider.
      if (!(error instanceof AiError && error.kind === "api" && error.retryable)) throw error;
      // Bound untrusted Retry-After values and preserve longer concurrent cooldowns.
      const cooldown = Math.max(config.REVIEW_COOLDOWN_MS, Math.min(error.retryAfterMs ?? 0, 86_400_000));
      const next = Math.max(unavailableUntil.get(client) ?? 0, Date.now() + cooldown);
      unavailableUntil.set(client, next);
      earliestRetry = Math.min(earliestRetry, next);
      log.warn({ job: job.id, provider: client.provider, model: client.model, status: error.status, cooldown },
        "review provider unavailable");
    } finally {
      const elapsed = signal.aborted ? limit : Math.ceil(performance.now() - start);
      budget.review_ms += elapsed;
      db.prepare("UPDATE jobs SET review_ms = review_ms + ? WHERE id = ?").run(elapsed - limit, job.id);
    }
  }
  if (budget.review_ms >= config.REVIEW_TOTAL_TIMEOUT_MS || budget.review_requests >= config.REVIEW_MAX_REQUESTS) {
    throw new ReviewBudgetExceeded();
  }
  if (earliestRetry === Infinity) throw new ReviewInputTooLarge();
  throw new AiError("Review providers unavailable", "api", true, undefined, Math.max(0, earliestRetry - Date.now()));
}
