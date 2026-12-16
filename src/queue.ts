import type { DB } from "./db.js";
import type { Config } from "./config.js";

/**
 * review      - AI code review of an MR's head commit
 * e2e_report  - a pipeline finished: report e2e results on its MR (mr_iid 0 = find the MR from the pipeline)
 * e2e_play    - a pipeline is waiting on manual jobs: start the e2e ones if the repo opted in
 * e2e_run     - someone commented "@bot retest": rerun the MR's e2e tests
 * postmerge_mr        - an MR was merged: release-note entry, environment cleanup
 * postmerge_pipeline  - a default-branch pipeline finished: report it on the merged MR
 * changelog_edit      - someone commented "@bot changelog <text>"
 * release_notes       - a tag was pushed: create or update its GitLab Release notes
 */
export type JobKind =
  | "review"
  | "e2e_report"
  | "e2e_play"
  | "e2e_run"
  | "postmerge_mr"
  | "postmerge_pipeline"
  | "changelog_edit"
  | "release_notes";

export interface Job {
  id: number;
  kind: JobKind;
  project_id: number;
  mr_iid: number;
  head_sha: string | null;
  target_branch?: string | null;
  review_result?: string | null;
  payload: string;
  attempts: number;
}

export interface EnqueueInput {
  kind: JobKind;
  projectId: number;
  mrIid: number;
  headSha?: string | null;
  /** Automatic reviews also depend on the target's diff and rules. Older webhooks can omit it. */
  targetBranch?: string;
  previousTargetBranch?: string;
  /** An unchanged poll can revive a skipped review, but must not backfill previously unseen work. */
  resumeOnly?: boolean;
  /** Manual commands pass a unique suffix so they always run, even for an already-reviewed SHA. */
  dedupeSuffix?: string;
  payload?: Record<string, unknown>;
}

export const MAX_ATTEMPTS = 3;

type HostPolicy = Partial<Pick<Config, "BOT_ALLOWED_PROJECTS" | "BOT_REVIEW_ONLY">>;

export function allowsJob(policy: HostPolicy, projectId: number, kind: JobKind): boolean {
  return (!policy.BOT_REVIEW_ONLY || kind === "review") &&
    (!policy.BOT_ALLOWED_PROJECTS || policy.BOT_ALLOWED_PROJECTS.includes(projectId));
}

// A subsequent ready/open event can make these jobs eligible. Keep terminal skips
// (disabled by policy, no reviewable files) and completed work deduplicated.
const REARMABLE_SKIPS = new Set([
  "draft MR", "MR is closed", "MR is locked", "superseded review",
  "GitLab has not computed the diff yet", "newer commits pushed; a later job reviews them", // older versions
]);

export class Queue {
  constructor(private db: DB, private policy: HostPolicy = {}) {}

  allows(input: EnqueueInput): boolean {
    return allowsJob(this.policy, input.projectId, input.kind);
  }

  /** Returns true if a new job was queued, false if identical work already exists. */
  enqueue(input: EnqueueInput): boolean {
    if (!this.allows(input)) return false;
    const automatic = input.kind === "review" && !input.dedupeSuffix;
    // A comment seen via webhook and polling is one request even if a push lands between them.
    const sha = input.kind === "review" && input.payload?.manual ? "-" : input.headSha ?? "-";
    const key = [input.kind, input.projectId, input.mrIid, sha, input.dedupeSuffix ?? ""].join(":");
    if (automatic) return this.db.transaction(() => this.enqueueReview(input, key)).immediate();
    return this.insert(input, key);
  }

  private enqueueReview(input: EnqueueInput, key: string): boolean {
    // The first automatic job keeps its legacy key. Each retarget starts a new
    // generation, even for main -> release -> main at an unchanged source SHA.
    const last = this.db.prepare(
      `SELECT id, target_branch, status, last_error FROM jobs
       WHERE kind = 'review' AND project_id = ? AND mr_iid = ? AND head_sha IS ?
         AND (dedupe_key = ? OR target_branch IS NOT NULL)
       ORDER BY id DESC LIMIT 1`,
    ).get(input.projectId, input.mrIid, input.headSha ?? null, key) as
      | { id: number; target_branch: string | null; status: string; last_error: string }
      | undefined;
    if (!last) return !input.resumeOnly && this.insert(input, key, input.targetBranch);

    const target = input.targetBranch;
    const previous = last.target_branch ?? input.previousTargetBranch;
    if (target && previous && previous !== target) {
      if (input.resumeOnly) return false;
      if (!last.target_branch) {
        // A pending older webhook without target metadata belongs to the previous branch.
        this.db.prepare("UPDATE jobs SET target_branch = ? WHERE id = ?").run(previous, last.id);
      }
      return this.insert(input, `${key}after-${last.id}`, target);
    }
    // One source may know the target before the other. Fill the gap without
    // charging for two reviews or losing the next actual change of target.
    if (target && !last.target_branch) {
      this.db.prepare("UPDATE jobs SET target_branch = ? WHERE id = ?").run(target, last.id);
    }
    if (last.status !== "skipped" || !REARMABLE_SKIPS.has(last.last_error)) return false;
    this.db.prepare(
      `UPDATE jobs SET status = 'queued', attempts = 0, review_requests = 0, review_ms = 0, last_error = NULL, run_after = datetime('now'),
         updated_at = datetime('now') WHERE id = ?`,
    ).run(last.id);
    return true;
  }

  private insert(input: EnqueueInput, key: string, target?: string): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO jobs (kind, project_id, mr_iid, head_sha, target_branch, dedupe_key, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`,
      )
      .run(input.kind, input.projectId, input.mrIid, input.headSha ?? null, target ?? null, key, JSON.stringify(input.payload ?? {}));
    return res.changes > 0;
  }

  /** Atomically takes the oldest ready job, with at most one reviewer per MR. */
  claim(): Job | undefined {
    return this.db
      .prepare(
        `UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = datetime('now')
         WHERE id = (
           SELECT j.id FROM jobs j WHERE j.status = 'queued' AND j.run_after <= datetime('now')
             AND (j.kind <> 'review' OR NOT EXISTS (
               SELECT 1 FROM jobs active WHERE active.kind = 'review' AND active.status = 'running'
                 AND active.project_id = j.project_id AND active.mr_iid = j.mr_iid
             ))
           ORDER BY j.id LIMIT 1
         )
         RETURNING id, kind, project_id, mr_iid, head_sha, target_branch, review_result, payload, attempts`,
      )
      .get() as Job | undefined;
  }

  finish(id: number, status: "done" | "skipped", note?: string): void {
    this.db
      .prepare(`UPDATE jobs SET status = ?, last_error = ?, review_result = NULL, updated_at = datetime('now') WHERE id = ?`)
      .run(status, note ?? null, id);
  }

  /** Retries with backoff (1 min, 4 min) and gives up after MAX_ATTEMPTS. Returns true if it will retry. */
  fail(job: Job, error: string, retryable = true, retryAfterMs?: number): boolean {
    const retry = retryable && job.attempts < MAX_ATTEMPTS;
    const delaySeconds = retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
      ? Math.max(0, Math.ceil(retryAfterMs / 1000)) : job.attempts * job.attempts * 60;
    this.db
      .prepare(
        `UPDATE jobs SET status = ?, last_error = ?, updated_at = datetime('now'),
           review_result = CASE WHEN ? THEN review_result ELSE NULL END,
           run_after = datetime('now', ?) WHERE id = ?`,
      )
      .run(retry ? "queued" : "failed", error.slice(0, 4000), Number(retry), `+${delaySeconds} seconds`, job.id);
    return retry;
  }

  /** Jobs left 'running' by a crash or restart go back to the queue. */
  recoverStuck(): number {
    return this.db
      .prepare(`UPDATE jobs SET status = 'queued', updated_at = datetime('now') WHERE status = 'running'`)
      .run().changes;
  }
}
