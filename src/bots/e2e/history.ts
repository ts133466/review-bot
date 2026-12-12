/**
 * Remembers e2e test outcomes across pipelines, so a report can say
 * "this test also fails on main" or "this passed on the same commit before":
 * strong hints that a failure is flaky or pre-existing rather than caused by the MR.
 */
import type { DB } from "../../db.js";
import type { Outcome } from "./results.js";

export interface RunInfo {
  projectId: number;
  pipelineId: number;
  runKey: string;
  sha: string;
  ref: string;
  isDefaultBranch: boolean;
}

export interface TestHistory {
  /** An earlier run on the exact same commit passed this test. */
  passedOnSameCommit: boolean;
  /** Recent runs of this test on the default branch (last 30 days, at most 20). */
  defaultBranchRuns: number;
  defaultBranchFailures: number;
}

const FAILED = `('failed', 'error')`;

/** Look up history BEFORE recording the current run, so the run doesn't count as its own evidence. */
export function historyFor(db: DB, projectId: number, sha: string, testKeys: string[]): Map<string, TestHistory> {
  const sameCommit = db.prepare(
    `SELECT 1 FROM test_results WHERE project_id = ? AND sha = ? AND test_key = ? AND status = 'success' LIMIT 1`,
  );
  const onDefault = db.prepare(
    `SELECT COUNT(*) AS runs, SUM(CASE WHEN status IN ${FAILED} THEN 1 ELSE 0 END) AS failures FROM (
       SELECT status FROM test_results
       WHERE project_id = ? AND test_key = ? AND default_branch = 1 AND recorded_at >= datetime('now', '-30 days')
       ORDER BY recorded_at DESC LIMIT 20)`,
  );
  const out = new Map<string, TestHistory>();
  for (const key of testKeys) {
    const d = onDefault.get(projectId, key) as { runs: number; failures: number | null };
    out.set(key, {
      passedOnSameCommit: !!sameCommit.get(projectId, sha, key),
      defaultBranchRuns: d.runs,
      defaultBranchFailures: d.failures ?? 0,
    });
  }
  return out;
}

/** Tests that pass now but failed earlier on the same commit: flaky by definition. */
export function passedAfterEarlierFailure(db: DB, projectId: number, sha: string, outcomes: Outcome[]): Outcome[] {
  const failedBefore = new Set(
    (
      db
        .prepare(`SELECT DISTINCT test_key FROM test_results WHERE project_id = ? AND sha = ? AND status IN ${FAILED}`)
        .all(projectId, sha) as { test_key: string }[]
    ).map((r) => r.test_key),
  );
  return outcomes.filter((o) => o.status === "success" && failedBefore.has(o.testKey));
}

export function recordRun(db: DB, run: RunInfo, outcomes: Outcome[]): boolean {
  const tx = db.transaction(() => {
    const fresh = db
      .prepare(`INSERT OR IGNORE INTO test_runs_seen (project_id, pipeline_id, run_key) VALUES (?, ?, ?)`)
      .run(run.projectId, run.pipelineId, run.runKey);
    if (fresh.changes === 0) return false;
    const ins = db.prepare(
      `INSERT INTO test_results (project_id, pipeline_id, sha, ref, default_branch, test_key, status) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const o of outcomes) {
      if (o.status === "skipped") continue;
      ins.run(run.projectId, run.pipelineId, run.sha, run.ref, run.isDefaultBranch ? 1 : 0, o.testKey, o.status);
    }
    return true;
  });
  return tx();
}

export function pruneHistory(db: DB, days = 90): void {
  db.prepare(`DELETE FROM test_results WHERE recorded_at < datetime('now', ?)`).run(`-${days} days`);
}

export function describeHistory(h: TestHistory | undefined): string {
  if (!h) return "no history";
  const parts: string[] = [];
  if (h.passedOnSameCommit) parts.push("passed in an earlier run on this same commit");
  if (h.defaultBranchRuns > 0) {
    parts.push(`failed ${h.defaultBranchFailures} of its last ${h.defaultBranchRuns} runs on the default branch`);
  } else {
    parts.push("no recent runs recorded on the default branch");
  }
  return parts.join("; ");
}
