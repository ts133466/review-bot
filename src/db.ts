import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = Database.Database;

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      event_uuid  TEXT PRIMARY KEY,
      received_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT NOT NULL,
      project_id  INTEGER NOT NULL,
      mr_iid      INTEGER NOT NULL,
      head_sha    TEXT,
      target_branch TEXT,
      review_result TEXT,
      review_requests INTEGER NOT NULL DEFAULT 0,
      review_ms INTEGER NOT NULL DEFAULT 0,
      -- identical dedupe_key = same piece of work; a second enqueue is ignored
      dedupe_key  TEXT NOT NULL UNIQUE,
      payload     TEXT NOT NULL DEFAULT '{}',
      status      TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'running', 'done', 'failed', 'skipped')),
      attempts    INTEGER NOT NULL DEFAULT 0,
      run_after   TEXT NOT NULL DEFAULT (datetime('now')),
      last_error  TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(status, run_after);
    CREATE INDEX IF NOT EXISTS jobs_mr ON jobs(kind, project_id, mr_iid, head_sha);

    -- Inline comments already posted, so re-reviews don't repeat themselves.
    CREATE TABLE IF NOT EXISTS review_comments (
      project_id  INTEGER NOT NULL,
      mr_iid      INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      job_id      INTEGER,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, mr_iid, fingerprint)
    );

    -- Last head SHA the poller saw per MR.
    CREATE TABLE IF NOT EXISTS poll_state (
      project_id  INTEGER NOT NULL,
      mr_iid      INTEGER NOT NULL,
      head_sha    TEXT NOT NULL,
      target_branch TEXT,
      PRIMARY KEY (project_id, mr_iid)
    );
    -- Pipelines already reported, per finish time (a retried job finishes the pipeline again).
    CREATE TABLE IF NOT EXISTS e2e_reports (
      project_id  INTEGER NOT NULL,
      pipeline_id INTEGER NOT NULL,
      finished_at TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, pipeline_id, finished_at)
    );

    -- Every e2e test outcome seen, to spot flaky tests and failures that already happen on the default branch.
    CREATE TABLE IF NOT EXISTS test_results (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id      INTEGER NOT NULL,
      pipeline_id     INTEGER NOT NULL,
      sha             TEXT NOT NULL,
      ref             TEXT NOT NULL,
      default_branch  INTEGER NOT NULL,
      test_key        TEXT NOT NULL,
      status          TEXT NOT NULL,
      recorded_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS test_results_key ON test_results(project_id, test_key, recorded_at);
    CREATE INDEX IF NOT EXISTS test_results_sha ON test_results(project_id, sha, test_key);
    -- One row per recorded run, so the same run is never counted twice (e.g. a job retried after a crash).
    CREATE TABLE IF NOT EXISTS test_runs_seen (
      project_id  INTEGER NOT NULL,
      pipeline_id INTEGER NOT NULL,
      run_key     TEXT NOT NULL,
      PRIMARY KEY (project_id, pipeline_id, run_key)
    );

    -- Merged MRs: release-note entry, post-merge pipeline result, release they shipped in.
    CREATE TABLE IF NOT EXISTS merged_mrs (
      project_id        INTEGER NOT NULL,
      mr_iid            INTEGER NOT NULL,
      title             TEXT NOT NULL,
      author            TEXT NOT NULL,
      web_url           TEXT NOT NULL,
      target_branch     TEXT NOT NULL,
      merged_at         TEXT,
      shas              TEXT NOT NULL,          -- JSON array: merge, squash and head commit
      category          TEXT,
      entry             TEXT,
      user_facing       INTEGER NOT NULL DEFAULT 1,
      breaking_note     TEXT,
      entry_source      TEXT,                   -- ai | title | manual | skip
      pipeline          TEXT,                   -- JSON: default-branch pipeline result
      cleanup           TEXT,                   -- JSON: environments stopped / errors
      released_in       TEXT,
      PRIMARY KEY (project_id, mr_iid)
    );

    CREATE TABLE IF NOT EXISTS poll_tags (
      project_id INTEGER NOT NULL,
      name       TEXT NOT NULL,
      commit_id  TEXT NOT NULL,
      PRIMARY KEY (project_id, name)
    );

    CREATE TABLE IF NOT EXISTS poll_cursor (
      project_key TEXT PRIMARY KEY,
      updated_after TEXT NOT NULL
    );
  `);
  // Preserve queued work and existing discussion history on upgrades.
  const migrations = {
    jobs: { target_branch: "TEXT", review_result: "TEXT", review_requests: "INTEGER NOT NULL DEFAULT 0", review_ms: "INTEGER NOT NULL DEFAULT 0" },
    poll_state: { target_branch: "TEXT" },
    review_comments: { job_id: "INTEGER" },
  };
  for (const [table, changes] of Object.entries(migrations)) {
    const columns = db.pragma(`table_info(${table})`) as { name: string }[];
    for (const [column, type] of Object.entries(changes)) {
      if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }
  return db;
}
