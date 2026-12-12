import type { DB } from "./db.js";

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
  payload: string;
  attempts: number;
}

export interface EnqueueInput {
  kind: JobKind;
  projectId: number;
  mrIid: number;
  headSha?: string | null;
  /** Manual commands pass a unique suffix so they always run, even for an already-reviewed SHA. */
  dedupeSuffix?: string;
  payload?: Record<string, unknown>;
}

const MAX_ATTEMPTS = 3;

export class Queue {
  constructor(private db: DB) {}

  /** Returns true if a new job was queued, false if identical work already exists. */
  enqueue(input: EnqueueInput): boolean {
    const key = [input.kind, input.projectId, input.mrIid, input.headSha ?? "-", input.dedupeSuffix ?? ""].join(":");
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs (kind, project_id, mr_iid, head_sha, dedupe_key, payload)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.kind, input.projectId, input.mrIid, input.headSha ?? null, key, JSON.stringify(input.payload ?? {}));
    return res.changes > 0;
  }

  /** Atomically takes the oldest ready job. */
  claim(): Job | undefined {
    return this.db
      .prepare(
        `UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = datetime('now')
         WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_after <= datetime('now')
                     ORDER BY id LIMIT 1)
         RETURNING id, kind, project_id, mr_iid, head_sha, payload, attempts`,
      )
      .get() as Job | undefined;
  }

  finish(id: number, status: "done" | "skipped", note?: string): void {
    this.db
      .prepare(`UPDATE jobs SET status = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(status, note ?? null, id);
  }

  /** Retries with backoff (1 min, 4 min) and gives up after MAX_ATTEMPTS. Returns true if it will retry. */
  fail(job: Job, error: string, retryable = true): boolean {
    const retry = retryable && job.attempts < MAX_ATTEMPTS;
    const delayMin = job.attempts * job.attempts;
    this.db
      .prepare(
        `UPDATE jobs SET status = ?, last_error = ?, updated_at = datetime('now'),
           run_after = datetime('now', ?) WHERE id = ?`,
      )
      .run(retry ? "queued" : "failed", error.slice(0, 4000), `+${delayMin} minutes`, job.id);
    return retry;
  }

  /** Jobs left 'running' by a crash or restart go back to the queue. */
  recoverStuck(): number {
    return this.db
      .prepare(`UPDATE jobs SET status = 'queued', updated_at = datetime('now') WHERE status = 'running'`)
      .run().changes;
  }
}
