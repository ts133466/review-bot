import { MARKERS } from "../shared.js";
import type { Category, MergedMr } from "./store.js";

export const CATEGORY_TITLE: Record<Category, string> = {
  feature: "✨ Features",
  fix: "🐛 Fixes",
  improvement: "⚡ Improvements",
  performance: "🚀 Performance",
  security: "🔒 Security",
  docs: "📚 Documentation",
  internal: "🔧 Internal",
};
const ORDER: Category[] = ["security", "feature", "fix", "improvement", "performance", "docs"];

const STATUS: Record<string, string> = { success: "✅ passed", failed: "❌ failed", canceled: "⚪ canceled" };

/** Same rule as GitLab's CI_COMMIT_REF_SLUG. */
export function refSlug(branch: string): string {
  return branch
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "-")
    .slice(0, 63)
    .replace(/^-+|-+$/g, "");
}

export interface NoteOptions {
  botUsername: string;
  changelog: boolean;
  pipelineReport: boolean;
  releaseUrl?: string | null;
}

/** The bot's single comment on a merged MR. Rebuilt from stored state each time, so every update is consistent. */
export function renderPostMergeNote(m: MergedMr, o: NoteOptions): string {
  const parts = [MARKERS.postMerge, `### 🚀 After merge`];

  if (o.changelog) {
    if (m.entrySource === "skip") {
      parts.push(`**Release note:** left out of release notes.`);
    } else if (m.entry && m.category) {
      const label = m.userFacing ? CATEGORY_TITLE[m.category] : `${CATEGORY_TITLE.internal} (not shown to users)`;
      parts.push(`**Release note** · ${label}\n> ${m.entry}`);
    }
    if (m.breakingNote) parts.push(`⚠️ **Breaking change:** ${m.breakingNote}`);
    if (!m.releasedIn) {
      parts.push(
        `<sub>Reply \`@${o.botUsername} changelog <text>\` to change the entry (prefix \`fix:\`, \`feature:\`… to change its section), or \`@${o.botUsername} changelog skip\` to leave it out.</sub>`,
      );
    }
  }

  if (o.pipelineReport) {
    const p = m.pipeline;
    if (!p) {
      parts.push(`**Pipeline on \`${m.targetBranch}\`:** ⏳ waiting for it to finish`);
    } else {
      let line = `**Pipeline on \`${m.targetBranch}\`:** ${STATUS[p.status] ?? p.status} · [#${p.id}](${p.webUrl})`;
      if (p.failedJobs.length) line += ` · failed: ${p.failedJobs.map((j) => `[${j.name}](${j.url})`).join(", ")}`;
      parts.push(line);
      for (const d of p.deployments) {
        const env = d.url ? `[${d.environment}](${d.url})` : `\`${d.environment}\``;
        parts.push(d.status === "success" ? `🌐 Deployed to ${env}` : `🌐 Deployment to ${env}: ${d.status}`);
      }
    }
  }

  if (m.cleanup?.stopped.length) parts.push(`🧹 Stopped environment${m.cleanup.stopped.length > 1 ? "s" : ""} ${m.cleanup.stopped.map((e) => `\`${e}\``).join(", ")}`);
  if (m.cleanup?.errors.length) parts.push(`⚠️ Cleanup: ${m.cleanup.errors.join("; ")}`);
  if (m.releasedIn) parts.push(`📦 **Released in** ${o.releaseUrl ? `[${m.releasedIn}](${o.releaseUrl})` : `\`${m.releasedIn}\``}`);
  return parts.join("\n\n");
}

export interface ReleaseItem {
  iid: number;
  webUrl: string;
  author: string;
  category: Category;
  entry: string;
  userFacing: boolean;
  breakingNote: string | null;
}

/** GitLab Release description, grouped by section. Deterministic: same MRs in, same text out. */
export function renderReleaseNotes(tag: string, previousTag: string | null, items: ReleaseItem[]): string {
  const line = (i: ReleaseItem) => `- ${i.entry.replace(/\s+/g, " ").trim()} ([!${i.iid}](${i.webUrl}))`;
  const parts = [MARKERS.release, `## ${tag}`];

  const breaking = items.filter((i) => i.breakingNote);
  if (breaking.length) {
    parts.push(`### ⚠️ Breaking changes\n${breaking.map((i) => `- ${i.breakingNote} ([!${i.iid}](${i.webUrl}))`).join("\n")}`);
  }
  const visible = items.filter((i) => i.userFacing && i.category !== "internal");
  for (const cat of ORDER) {
    const inCat = visible.filter((i) => i.category === cat);
    if (inCat.length) parts.push(`### ${CATEGORY_TITLE[cat]}\n${inCat.map(line).join("\n")}`);
  }
  const internal = items.filter((i) => !i.userFacing || i.category === "internal");
  if (internal.length) {
    parts.push(`<details><summary>${CATEGORY_TITLE.internal} (${internal.length})</summary>\n\n${internal.map(line).join("\n")}\n</details>`);
  }
  if (items.length === 0) parts.push("No merge requests found for this release.");

  const authors = [...new Set(items.map((i) => i.author))].sort();
  // Plain names, not @mentions: publishing a release shouldn't notify everyone.
  if (authors.length) parts.push(`**Contributors:** ${authors.join(", ")}`);
  parts.push(
    `<sub>Generated from ${items.length} merged MR${items.length === 1 ? "" : "s"}${previousTag ? ` since ${previousTag}` : ""} by gitlab-bots. Edit freely: the bot only updates this text while the hidden marker on the first line is there.</sub>`,
  );
  return parts.join("\n\n");
}
