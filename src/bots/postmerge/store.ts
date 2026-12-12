import type { DB } from "../../db.js";

export const CATEGORIES = ["feature", "fix", "improvement", "performance", "security", "docs", "internal"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface PipelineResult {
  id: number;
  status: string;
  webUrl: string;
  failedJobs: { name: string; url: string }[];
  deployments: { environment: string; url: string | null; status: string }[];
}

export interface CleanupResult {
  stopped: string[];
  errors: string[];
}

export interface MergedMr {
  projectId: number;
  mrIid: number;
  title: string;
  author: string;
  webUrl: string;
  targetBranch: string;
  mergedAt: string | null;
  /** Merge, squash and head commit: any of them can be what lands on the target branch. */
  shas: string[];
  category: Category | null;
  entry: string | null;
  userFacing: boolean;
  breakingNote: string | null;
  entrySource: "ai" | "title" | "manual" | "skip" | null;
  pipeline: PipelineResult | null;
  cleanup: CleanupResult | null;
  releasedIn: string | null;
}

interface Row {
  project_id: number;
  mr_iid: number;
  title: string;
  author: string;
  web_url: string;
  target_branch: string;
  merged_at: string | null;
  shas: string;
  category: string | null;
  entry: string | null;
  user_facing: number;
  breaking_note: string | null;
  entry_source: string | null;
  pipeline: string | null;
  cleanup: string | null;
  released_in: string | null;
}

function fromRow(r: Row): MergedMr {
  return {
    projectId: r.project_id,
    mrIid: r.mr_iid,
    title: r.title,
    author: r.author,
    webUrl: r.web_url,
    targetBranch: r.target_branch,
    mergedAt: r.merged_at,
    shas: JSON.parse(r.shas) as string[],
    category: r.category as Category | null,
    entry: r.entry,
    userFacing: r.user_facing === 1,
    breakingNote: r.breaking_note,
    entrySource: r.entry_source as MergedMr["entrySource"],
    pipeline: r.pipeline ? (JSON.parse(r.pipeline) as PipelineResult) : null,
    cleanup: r.cleanup ? (JSON.parse(r.cleanup) as CleanupResult) : null,
    releasedIn: r.released_in,
  };
}

export function getMerged(db: DB, projectId: number, mrIid: number): MergedMr | null {
  const r = db.prepare(`SELECT * FROM merged_mrs WHERE project_id = ? AND mr_iid = ?`).get(projectId, mrIid) as Row | undefined;
  return r ? fromRow(r) : null;
}

export function saveMerged(db: DB, m: MergedMr): void {
  db.prepare(
    `INSERT INTO merged_mrs (project_id, mr_iid, title, author, web_url, target_branch, merged_at, shas, category, entry,
       user_facing, breaking_note, entry_source, pipeline, cleanup, released_in)
     VALUES (@projectId, @mrIid, @title, @author, @webUrl, @targetBranch, @mergedAt, @shas, @category, @entry,
       @userFacing, @breakingNote, @entrySource, @pipeline, @cleanup, @releasedIn)
     ON CONFLICT(project_id, mr_iid) DO UPDATE SET
       title = excluded.title, author = excluded.author, web_url = excluded.web_url, target_branch = excluded.target_branch,
       merged_at = excluded.merged_at, shas = excluded.shas, category = excluded.category, entry = excluded.entry,
       user_facing = excluded.user_facing, breaking_note = excluded.breaking_note, entry_source = excluded.entry_source,
       pipeline = excluded.pipeline, cleanup = excluded.cleanup, released_in = excluded.released_in`,
  ).run({
    ...m,
    shas: JSON.stringify(m.shas),
    userFacing: m.userFacing ? 1 : 0,
    pipeline: m.pipeline ? JSON.stringify(m.pipeline) : null,
    cleanup: m.cleanup ? JSON.stringify(m.cleanup) : null,
  });
}

/** Merged MRs whose merge, squash or head commit is this SHA. */
export function findMergedBySha(db: DB, projectId: number, sha: string): MergedMr[] {
  const rows = db
    .prepare(
      `SELECT m.* FROM merged_mrs m, json_each(m.shas) s
       WHERE m.project_id = ? AND m.merged_at IS NOT NULL AND s.value = ?`,
    )
    .all(projectId, sha) as Row[];
  return rows.map(fromRow);
}
