import { createHash } from "node:crypto";
import { GitLabError, type DiffRefs, type GitLabClient, type MergeRequest } from "../../gitlab/client.js";
import type { DB } from "../../db.js";
import { MARKERS, upsertBotNote } from "../shared.js";
import type { ParsedFileDiff } from "./diff.js";
import { SEVERITIES, type Finding, type Review, type Severity } from "./llm.js";
import type { CompiledRules } from "./rules.js";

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
  mr: MergeRequest;
  botUsername: string;
  review: Review;
  files: ParsedFileDiff[];
  skipped: { path: string; reason: string }[];
  minSeverity: Severity;
  /** Project rules: a rule's `min_severity` replaces `minSeverity` for the files it covers. */
  rules?: CompiledRules;
  maxComments: number;
  model: string;
  /** Provider that answered, and the ones passed over before it (quota reached, down). */
  provider?: string;
  fallbacks?: string[];
  /** One line on how big the MR is and which effort the review used. */
  scope?: string;
  configWarning?: string;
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
  const seen = db.prepare(`SELECT 1 FROM review_comments WHERE project_id = ? AND mr_iid = ? AND fingerprint = ?`);
  const remember = db.prepare(
    `INSERT OR IGNORE INTO review_comments (project_id, mr_iid, fingerprint) VALUES (?, ?, ?)`,
  );

  const threshold = (path: string) => input.rules?.forPath(path).minSeverity ?? input.minSeverity;
  const relevant = review.findings
    .filter((f) => severityAtLeast(f.severity, threshold(f.path)))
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
    if (posted >= input.maxComments) {
      unanchored.push(f);
      continue;
    }
    try {
      await gitlab.createInlineDiscussion(mr.project_id, mr.iid, renderInlineBody(f), {
        ...refs,
        old_path: file.oldPath,
        new_path: file.newPath,
        new_line: line.newLine,
        ...(line.kind === "context" ? { old_line: line.oldLine } : {}),
      });
      remember.run(mr.project_id, mr.iid, fp);
      posted++;
    } catch (e) {
      // GitLab rejects a position it can't place (400); fall back to the summary instead of losing the finding.
      if (e instanceof GitLabError && e.status === 400) unanchored.push(f);
      else throw e;
    }
  }

  const body = renderSummary(input, unanchored, posted, duplicates);
  await upsertBotNote(gitlab, mr, input.botUsername, SUMMARY_MARKER, body);

  return { posted, duplicates, unanchored: unanchored.length };
}

function renderSummary(input: PostInput, unanchored: Finding[], posted: number, duplicates: number): string {
  const { review, mr } = input;
  const counts = SEVERITIES.map((s) => [s, review.findings.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${ICON[s]} ${n} ${s}`)
    .join(" · ");

  const parts = [
    SUMMARY_MARKER,
    `### 🤖 AI review`,
    `**Risk:** ${RISK[review.risk]}  ·  **Findings:** ${counts || "none"}  ·  reviewed \`${mr.sha.slice(0, 8)}\``,
    ...(input.scope ? [`**Scope:** ${input.scope}`] : []),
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
  if (input.skipped.length) {
    parts.push(
      `<details><summary>Files not reviewed (${input.skipped.length})</summary>\n\n` +
        input.skipped.map((s) => `- \`${s.path}\` — ${s.reason}`).join("\n") +
        `\n</details>`,
    );
  }
  if (input.configWarning) parts.push(`⚠️ ${input.configWarning}`);
  const model = input.provider && !input.model.startsWith(`${input.provider}/`) ? `${input.provider}/${input.model}` : input.model;
  const fallback = input.fallbacks?.length ? ` (fallback; ${input.fallbacks.join("; ")})` : "";
  parts.push(
    `<sub>Model: ${model}${fallback}. Comment \`@${input.botUsername} review\` to run again. AI review can be wrong — use your judgment.</sub>`,
  );
  return parts.join("\n\n");
}

export async function postNotice(gitlab: GitLabClient, mr: MergeRequest, botUsername: string, text: string) {
  await upsertBotNote(gitlab, mr, botUsername, SUMMARY_MARKER, `### 🤖 AI review\n\n${text}`);
}
