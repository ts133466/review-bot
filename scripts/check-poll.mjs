// Read the running container's SQLite database without printing credentials or MR text.
import Database from "better-sqlite3";
const db = new Database(process.env.DATABASE_PATH, { readonly: true, fileMustExist: true });
const cursor = db.prepare("SELECT updated_after FROM poll_cursor WHERE project_key = ?");
const intervalMs = Number(process.env.POLL_INTERVAL_SECONDS || 60) * 1000;
for (const project of (process.env.POLL_PROJECTS || "").split(",").map(s => s.trim()).filter(Boolean)) {
  const last = cursor.get(project)?.updated_after;
  if (!last || Date.now() - Date.parse(last) > 3 * intervalMs) {
    console.error("No recent completed GitLab poll for", project, "— wait a minute, then check status and logs.");
    process.exitCode = 1;
    continue;
  }
  console.log("Last GitLab poll for", project, "started at", last);
  console.log("Open a new non-draft MR or add a fresh /bot review comment on an open MR.");
  if (/^\d+$/.test(project)) {
    const jobs = db.prepare(`SELECT mr_iid AS mr, substr(head_sha, 1, 8) AS revision, status, attempts,
      review_requests AS requests FROM jobs WHERE kind = 'review' AND project_id = ? ORDER BY id DESC LIMIT 5`).all(project);
    if (jobs.length) console.table(jobs);
  }
}
db.close();
