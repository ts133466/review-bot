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
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

export function parseFileDiff(d: MrDiff): ParsedFileDiff {
  const lines = new Map<number, LineInfo>();
  const out: string[] = [];
  let oldNo = 0;
  let newNo = 0;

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
    } else if (raw.startsWith("-")) {
      out.push(`${pad("")} - ${raw.slice(1)}`);
      oldNo++;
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
  skipped: { path: string; reason: string; excluded?: boolean }[];
}

export function selectDiffs(diffs: MrDiff[], ignore: string[], maxChars: number): SelectedDiffs {
  const isIgnored = picomatch(ignore, { dot: true });
  const files: ParsedFileDiff[] = [];
  const skipped: SelectedDiffs["skipped"] = [];
  let budget = maxChars;

  for (const d of diffs) {
    const path = d.new_path || d.old_path;
    if (isIgnored(path) || (d.old_path && isIgnored(d.old_path))) {
      skipped.push({ path, reason: "ignored by pattern", excluded: true });
      continue;
    }
    if (d.generated_file) {
      skipped.push({ path, reason: "generated file", excluded: true });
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
    if (!parsed.annotated) {
      skipped.push({ path, reason: "no readable diff hunks" });
      continue;
    }
    if (parsed.annotated.length > budget) {
      skipped.push({ path, reason: "review size limit reached (REVIEW_MAX_DIFF_CHARS)" });
      continue;
    }
    budget -= parsed.annotated.length;
    files.push(parsed);
  }
  return { files, skipped };
}
