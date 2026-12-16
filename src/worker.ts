import { setTimeout as sleep } from "node:timers/promises";
import { runE2ePlay, runE2eReport, runE2eRun } from "./bots/e2e/index.js";
import { runChangelogEdit, runPostMergeMr, runPostMergePipeline, runReleaseNotes } from "./bots/postmerge/index.js";
import { assertCurrent, DiffPending, runReview, Superseded } from "./bots/review/index.js";
import { ReviewBudgetExceeded, ReviewInputTooLarge } from "./bots/review/router.js";
import { AiError } from "./ai/index.js";
import { MARKERS, upsertBotNote, type BotDeps } from "./bots/shared.js";
import { GitLabError } from "./gitlab/client.js";
import { allowsJob, MAX_ATTEMPTS, type Job, type JobKind, type Queue } from "./queue.js";
import { RepoConfigError } from "./repoConfig.js";

/** Each handler returns a reason when it skipped the job, undefined when it did the work. */
const HANDLERS: Record<JobKind, (job: Job, deps: BotDeps) => Promise<string | undefined>> = {
  review: runReview,
  e2e_report: runE2eReport,
  e2e_play: runE2ePlay,
  e2e_run: runE2eRun,
  postmerge_mr: runPostMergeMr,
  postmerge_pipeline: runPostMergePipeline,
  changelog_edit: runChangelogEdit,
  release_notes: runReleaseNotes,
};

export function isRetryable(e: unknown): boolean {
  if (e instanceof DiffPending) return true;
  if (e instanceof AiError) return e.retryable; // every AI provider's errors arrive as AiError
  if (e instanceof GitLabError) return e.retryable;
  if (e instanceof TypeError && /fetch failed/i.test(e.message)) return true; // network
  if (e instanceof DOMException && e.name === "TimeoutError") return true;
  return false;
}

// Provider error bodies can echo credentials, prompts or submitted code.
function publicError(e: unknown, job: Job): string {
  if (e instanceof RepoConfigError || e instanceof DiffPending || e instanceof ReviewBudgetExceeded || e instanceof ReviewInputTooLarge) return e.message;
  if (e instanceof GitLabError) return `GitLab returned HTTP ${e.status} (job ${job.id}).`;
  if (e instanceof AiError) {
    const reason = e.kind === "refused" ? "Model declined the review. Human review needed" :
      e.kind === "config" || e.status === 401 || e.status === 403 ? "Check the AI configuration and provider permissions" :
      e.kind === "truncated" ? "Model response exceeded the output limit" :
      e.kind === "invalid_output" ? "Invalid model response" : "AI provider unavailable";
    return `${reason} (job ${job.id}).`;
  }
  return `See server logs for job ${job.id}.`;
}

export class Worker {
  private running = false;
  private loops: Promise<void>[] = [];

  constructor(
    private queue: Queue,
    private deps: BotDeps,
    /** How long an idle worker waits before checking the queue again. */
    private idleMs = 2000,
  ) {}

  start(concurrency: number): void {
    this.running = true;
    for (let i = 0; i < concurrency; i++) this.loops.push(this.loop());
  }

  async stop(): Promise<void> {
    this.running = false;
    await Promise.all(this.loops);
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const job = this.queue.claim();
      if (!job) {
        await sleep(this.idleMs);
        continue;
      }
      await this.handle(job);
    }
  }

  private async handle(job: Job): Promise<void> {
    const log = this.deps.log.child({ job: job.id, kind: job.kind, project: job.project_id, mr: job.mr_iid });
    // The operator can restrict a host with work still queued from an earlier run.
    if (!allowsJob(this.deps.config, job.project_id, job.kind)) {
      this.queue.finish(job.id, "skipped", "blocked by host policy");
      return;
    }
    try {
      const skipped = await HANDLERS[job.kind](job, this.deps);
      if (skipped) {
        log.info({ reason: skipped }, "job skipped");
        this.queue.finish(job.id, "skipped", skipped);
      } else {
        this.queue.finish(job.id, "done");
      }
    } catch (e) {
      if (e instanceof Superseded) {
        this.queue.finish(job.id, "skipped", "superseded review");
        return;
      }
      const msg = publicError(e, job);
      const retryable = isRetryable(e);
      // Keep the MR claim until the final notice has also been guarded and posted.
      if (!retryable || job.attempts >= MAX_ATTEMPTS) {
        try {
          await this.reportFailure(job, msg);
        } catch (err) {
          if (err instanceof Superseded) {
            this.queue.finish(job.id, "skipped", "superseded review");
            return;
          }
          log.warn({ err }, "could not report failure");
        }
      }
      const delayMs = e instanceof DiffPending ? 10_000 * job.attempts ** 2 :
        e instanceof AiError && e.retryAfterMs ? Math.max(e.retryAfterMs, 60_000 * job.attempts ** 2) : undefined;
      const willRetry = this.queue.fail(job, msg, retryable, delayMs);
      const error = e instanceof AiError ? { kind: e.kind, status: e.status } : e;
      log.error({ err: error, willRetry, attempt: job.attempts }, "job failed");
    }
  }

  /** Tells the MR when a job gave up, so failures aren't silent. */
  private async reportFailure(job: Job, msg: string): Promise<void> {
    // Background jobs fail quietly in the log; jobs someone asked for or will look for say so on the MR.
    if (!job.mr_iid || !["review", "e2e_report", "e2e_run", "changelog_edit"].includes(job.kind)) return;
    const { gitlab, botUsername } = this.deps;
    const mr = { project_id: job.project_id, iid: job.mr_iid };
    const short = msg.slice(0, 300);
    if (job.kind === "review") {
      await upsertBotNote(gitlab, mr, botUsername, MARKERS.review,
        `### 🤖 AI review\n\n⚠️ The review failed: ${short}\n\nComment \`@${botUsername} review\` to try again.`,
        () => assertCurrent(job, this.deps, true));
    } else if (job.kind === "e2e_report") {
      await upsertBotNote(gitlab, mr, botUsername, MARKERS.e2e,
        `### 🧪 E2E tests\n\n⚠️ Couldn't build the e2e report: ${short}`);
    } else if (job.kind === "e2e_run") {
      await gitlab.createNote(job.project_id, job.mr_iid, `⚠️ Couldn't rerun the e2e tests: ${short}`);
    } else {
      await gitlab.createNote(job.project_id, job.mr_iid, `⚠️ Couldn't save the release note: ${short}`);
    }
  }
}
