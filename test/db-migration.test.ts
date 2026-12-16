import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { Queue } from "../src/queue.js";

it("upgrades a database with existing jobs, poll state and discussion history and reopens it", () => {
  const dir = mkdtempSync(join(tmpdir(), "bot-upgrade-"));
  const path = join(dir, "bots.db");
  let db = openDb(path);
  try {
    // Recreate the previous release's columns.
    db.exec(`
      ALTER TABLE jobs DROP COLUMN review_requests;
      ALTER TABLE jobs DROP COLUMN review_ms;
      ALTER TABLE jobs DROP COLUMN review_result;
      ALTER TABLE jobs DROP COLUMN target_branch;
      ALTER TABLE poll_state DROP COLUMN target_branch;
      ALTER TABLE review_comments DROP COLUMN job_id;
      INSERT INTO jobs(kind,project_id,mr_iid,head_sha,dedupe_key,status)
        VALUES ('review',7,3,'abc','review:7:3:abc:','running');
      INSERT INTO poll_state VALUES (7,3,'abc');
      INSERT INTO review_comments(project_id,mr_iid,fingerprint) VALUES (7,3,'fp');
    `);
    db.close();
    db = openDb(path);
    const queue = new Queue(db);
    expect(queue.recoverStuck()).toBe(1);
    expect(queue.enqueue({ kind: "review", projectId: 7, mrIid: 3, headSha: "abc", targetBranch: "main" })).toBe(false);
    expect(queue.claim()).toMatchObject({ head_sha: "abc", target_branch: "main", review_result: null });
    db.close();
    db = openDb(path);
    expect(db.prepare("SELECT * FROM jobs").get()).toMatchObject({ review_requests: 0, review_ms: 0, status: "running" });
    expect(db.prepare("SELECT * FROM poll_state").get()).toMatchObject({ head_sha: "abc", target_branch: null });
    expect(db.prepare("SELECT * FROM review_comments").get()).toMatchObject({ fingerprint: "fp", job_id: null });
    expect(db.pragma("quick_check", { simple: true })).toBe("ok");
  } finally {
    if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
