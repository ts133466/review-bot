/**
 * Parses GitLab's per-file unified diffs so that:
 *  1. the AI sees every line labelled with its line number in the new file, and
 *  2. we can check that a comment the AI returns points at a line GitLab will accept
 *     for an inline comment (an added line, or an unchanged line shown in the diff).
 */
import picomatch from "picomatch";
import type { MrDiff } from "../../gitlab/client.js";

export interface LineInfo {
  kind: "added" | "context";
  newLine: number;
  oldLine?: number; // set for context lines; GitLab needs both numbers for those
}

export interface ParsedFileDiff {
  oldPath: string;
  newPath: string;
  status: "added" | "deleted" | "renamed" | "modified";
  /** Diff text with new-file line numbers, as shown to the model. */
  annotated: string;
  /** new-file line number -> what GitLab needs to anchor an inline comment there */
  lines: Map<number, LineInfo>;
  /** Lines added and removed, for sizing the change. */
  added: number;
  removed: number;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

export function parseFileDiff(d: MrDiff): ParsedFileDiff {
  const lines = new Map<number, LineInfo>();
  const out: string[] = [];
  let oldNo = 0;
  let newNo = 0;
  let added = 0;
  let removed = 0;

  for (const raw of d.diff.split("\n")) {
    const hunk = raw.match(HUNK);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      out.push(raw);
      continue;
    }
    if (raw.startsWith("\\")) continue; // "\ No newline at end of file"
    if (raw.startsWith("+")) {
      lines.set(newNo, { kind: "added", newLine: newNo });
      out.push(`${pad(newNo)} + ${raw.slice(1)}`);
      newNo++;
      added++;
    } else if (raw.startsWith("-")) {
      out.push(`${pad("")} - ${raw.slice(1)}`);
      oldNo++;
      removed++;
    } else if (raw.startsWith(" ")) {
      lines.set(newNo, { kind: "context", newLine: newNo, oldLine: oldNo });
      out.push(`${pad(newNo)}   ${raw.slice(1)}`);
      oldNo++;
      newNo++;
    }
    // anything else (empty trailing line) is ignored
  }

  return {
    oldPath: d.old_path,
    newPath: d.new_path,
    status: d.new_file ? "added" : d.deleted_file ? "deleted" : d.renamed_file ? "renamed" : "modified",
    annotated: out.join("\n"),
    lines,
    added,
    removed,
  };
}

function pad(n: number | string): string {
  return String(n).padStart(6, " ");
}

/** Lock files, build output and the like: noise for a reviewer. */
export const DEFAULT_IGNORE = [
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/*.lock",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
  "**/dist/**",
  "**/build/**",
  "**/vendor/**",
  "**/*.snap",
  "**/*.svg",
  "**/*.png",
  "**/*.jpg",
  "**/*.gif",
];

export interface SelectedDiffs {
  files: ParsedFileDiff[];
  /** Files not sent to the model, with the reason. Always reported to the MR so nothing is silently skipped. */
  skipped: { path: string; reason: string }[];
}

/**
 * Picks the files to send to the model, within `maxChars`. With `priority`, higher-priority files
 * (e.g. critical modules) claim the budget first, so they are the last to be left out of a large MR;
 * the files are also returned in that order. Equal priorities keep GitLab's order.
 */
export function selectDiffs(diffs: MrDiff[], ignore: string[], maxChars: number, priority?: (path: string) => number): SelectedDiffs {
  const isIgnored = picomatch(ignore, { dot: true });
  const files: ParsedFileDiff[] = [];
  const skipped: SelectedDiffs["skipped"] = [];
  let budget = maxChars;
  const pathOf = (d: MrDiff) => d.new_path || d.old_path;
  const ordered = priority ? diffs.map((d, i) => ({ d, i, p: priority(pathOf(d)) })).sort((a, b) => b.p - a.p || a.i - b.i).map((x) => x.d) : diffs;

  for (const d of ordered) {
    const path = d.new_path || d.old_path;
    if (isIgnored(path)) {
      skipped.push({ path, reason: "ignored by pattern" });
      continue;
    }
    if (d.generated_file) {
      skipped.push({ path, reason: "generated file" });
      continue;
    }
    if (d.too_large || d.collapsed || (!d.diff && !d.deleted_file)) {
      skipped.push({ path, reason: "diff too large or not available from GitLab" });
      continue;
    }
    if (d.deleted_file) {
      skipped.push({ path, reason: "file deleted" });
      continue;
    }
    const parsed = parseFileDiff(d);
    if (parsed.annotated.length > budget) {
      skipped.push({ path, reason: "review size limit reached (REVIEW_MAX_DIFF_CHARS)" });
      continue;
    }
    budget -= parsed.annotated.length;
    files.push(parsed);
  }
  return { files, skipped };
}
