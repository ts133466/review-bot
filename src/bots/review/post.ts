import { createHash } from "node:crypto";
import { GitLabError, type DiffRefs, type GitLabClient, type MergeRequest } from "../../gitlab/client.js";
import type { DB } from "../../db.js";
import { MARKERS, upsertBotNote } from "../shared.js";
import type { ParsedFileDiff, SelectedDiffs } from "./diff.js";
import { SEVERITIES, type Finding, type Review, type Severity } from "./llm.js";

export const SUMMARY_MARKER = MARKERS.review;

const ICON: Record<Severity, string> = { critical: "🔴", major: "🟠", minor: "🟡", nit: "⚪" };
const RISK: Record<Review["risk"], string> = { low: "🟢 Low", medium: "🟡 Medium", high: "🔴 High" };

export function fingerprint(f: Finding): string {
  return createHash("sha1").update(`${f.path}\n${f.title.trim().toLowerCase()}`).digest("hex").slice(0, 16);
}

export function severityAtLeast(s: Severity, min: Severity): boolean {
  return SEVERITIES.indexOf(s) <= SEVERITIES.indexOf(min);
}

export function renderInlineBody(f: Finding): string {
  let body = `${ICON[f.severity]} **${f.severity}** · ${f.category} — **${f.title}**\n\n${f.body}`;
  if (f.suggestion !== null && !f.suggestion.includes("```") && !f.suggestion.includes("\n")) {
    body += `\n\n\`\`\`suggestion:-0+0\n${f.suggestion}\n\`\`\``;
  }
  return body + `\n\n<sub>🤖 Automated review — reply here or resolve if it doesn't apply.</sub>`;
}

export interface PostInput {
  gitlab: GitLabClient;
  db: DB;
  jobId: number;
  mr: MergeRequest;
  botUsername: string;
  review: Review;
  files: ParsedFileDiff[];
  skipped: SelectedDiffs["skipped"];
  minSeverity: Severity;
  maxComments: number;
  route: { provider: string; model: string; profile: string; reason: string; effort: string | null; backup: boolean };
  beforeWrite: () => Promise<void>;
}

export interface PostResult {
  posted: number;
  duplicates: number;
  unanchored: number;
}

export async function postReview(input: PostInput): Promise<PostResult> {
  const { gitlab, db, mr, review } = input;
  const refs = mr.diff_refs as DiffRefs;
  const byPath = new Map(input.files.map((f) => [f.newPath, f]));
  // Include successful writes from earlier attempts of this same job.
  const prior = db.prepare("SELECT count(*) AS n FROM review_comments WHERE project_id = ? AND mr_iid = ? AND job_id = ?")
    .get(mr.project_id, mr.iid, input.jobId) as { n: number };
  const seen = db.prepare(`SELECT 1 FROM review_comments WHERE project_id = ? AND mr_iid = ? AND fingerprint = ?`);
  const remember = db.prepare(
    `INSERT OR IGNORE INTO review_comments (project_id, mr_iid, fingerprint, job_id) VALUES (?, ?, ?, ?)`,
  );

  const relevant = review.findings
    .filter((f) => severityAtLeast(f.severity, input.minSeverity))
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));

  const unanchored: Finding[] = [];
  let posted = 0;
  let duplicates = 0;

  for (const f of relevant) {
    const file = byPath.get(f.path);
    const line = file?.lines.get(f.line);
    // The summary note is rewritten on every review, so findings without a line are always listed there.
    if (!file || !line) {
      unanchored.push(f);
      continue;
    }
    const fp = fingerprint(f);
    if (seen.get(mr.project_id, mr.iid, fp)) {
      duplicates++;
      continue;
    }
    if (prior.n + posted >= input.maxComments) {
      unanchored.push(f);
      continue;
    }
    await input.beforeWrite();
    try {
      await gitlab.createInlineDiscussion(mr.project_id, mr.iid, renderInlineBody(f), {
        ...refs,
        old_path: file.oldPath,
        new_path: file.newPath,
        new_line: line.newLine,
        ...(line.kind === "context" ? { old_line: line.oldLine } : {}),
      });
      remember.run(mr.project_id, mr.iid, fp, input.jobId);
      posted++;
    } catch (e) {
      // GitLab rejects a position it can't place (400); fall back to the summary instead of losing the finding.
      if (e instanceof GitLabError && e.status === 400) unanchored.push(f);
      else throw e;
    }
  }

  const body = renderSummary(input, unanchored, posted, duplicates);
  await upsertBotNote(gitlab, mr, input.botUsername, SUMMARY_MARKER, body, input.beforeWrite);

  return { posted, duplicates, unanchored: unanchored.length };
}

function renderSummary(input: PostInput, unanchored: Finding[], posted: number, duplicates: number): string {
  const { review, mr } = input;
  const counts = SEVERITIES.filter((s) => severityAtLeast(s, input.minSeverity))
    .map((s) => [s, review.findings.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${ICON[s]} ${n} ${s}`)
    .join(" · ");

  const missing = input.skipped.filter((s) => !s.excluded).length;
  const parts = [
    SUMMARY_MARKER,
    `### 🤖 AI review`,
    ...(missing ? [`⚠️ **Partial review** · ${input.files.length}/${input.files.length + missing} eligible files reviewed. Check the omitted files manually.`] : []),
    `**${missing ? "Risk in reviewed files" : "Risk"}:** ${RISK[review.risk]}  ·  **Findings:** ${counts || "none"}  ·  reviewed \`${mr.sha.slice(0, 8)}\``,
    review.summary,
  ];

  if (posted || duplicates) {
    parts.push(
      `${posted} new inline comment(s)` + (duplicates ? `, ${duplicates} already raised earlier and not repeated.` : "."),
    );
  }
  if (unanchored.length) {
    parts.push(
      `<details><summary>Findings not attached to a diff line (${unanchored.length})</summary>\n\n` +
        unanchored.map((f) => `- ${ICON[f.severity]} **${f.title}** — \`${f.path}:${f.line}\`<br>${f.body}`).join("\n") +
        `\n</details>`,
    );
  }
  if (input.skipped.length) parts.push(skippedFiles(input.skipped));
  const { provider, model, profile, reason, effort, backup } = input.route;
  parts.push(
    `<sub>Model: ${model} · ${provider}${backup ? " (backup)" : ""} · ${profile} (${reason}) · effort ${effort ?? "provider default"}.</sub>`,
    `<sub>Comment \`@${input.botUsername} review\` to run again. AI review can be wrong — use your judgment.</sub>`,
  );
  return parts.join("\n\n");
}

export function skippedFiles(skipped: SelectedDiffs["skipped"]): string {
  return `<details><summary>Files not reviewed (${skipped.length})</summary>\n\n` +
    skipped.map((s) => `- \`${s.path}\` — ${s.reason}`).join("\n") + "\n</details>";
}
