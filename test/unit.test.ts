import { describe, expect, it } from "vitest";
import { parseFileDiff, selectDiffs, DEFAULT_IGNORE } from "../src/bots/review/diff.js";
import { fingerprint, renderInlineBody, severityAtLeast } from "../src/bots/review/post.js";
import { openDb } from "../src/db.js";
import { parseCommand, routeHook } from "../src/gitlab/events.js";
import type { MrDiff } from "../src/gitlab/client.js";
import { Queue } from "../src/queue.js";

const diff = (over: Partial<MrDiff>): MrDiff => ({
  old_path: "src/a.ts",
  new_path: "src/a.ts",
  diff: "",
  new_file: false,
  renamed_file: false,
  deleted_file: false,
  ...over,
});

describe("parseFileDiff", () => {
  it("maps added and context lines to new-file numbers, with old numbers for context", () => {
    const p = parseFileDiff(
      diff({
        diff: ["@@ -10,4 +10,5 @@ function x() {", " keep1", "-old", "+new1", "+new2", " keep2", "\\ No newline at end of file", ""].join("\n"),
      }),
    );
    expect(p.lines.get(10)).toEqual({ kind: "context", newLine: 10, oldLine: 10 });
    expect(p.lines.get(11)).toEqual({ kind: "added", newLine: 11 });
    expect(p.lines.get(12)).toEqual({ kind: "added", newLine: 12 });
    expect(p.lines.get(13)).toEqual({ kind: "context", newLine: 13, oldLine: 12 });
    expect(p.lines.has(14)).toBe(false);
    expect(p.annotated).toContain("    11 + new1");
    expect(p.annotated).toContain("       - old");
  });

  it("handles multiple hunks", () => {
    const p = parseFileDiff(diff({ diff: "@@ -1,1 +1,1 @@\n-a\n+b\n@@ -50,1 +50,2 @@\n x\n+y\n" }));
    expect([...p.lines.keys()]).toEqual([1, 50, 51]);
  });
});

describe("selectDiffs", () => {
  it("skips ignored, deleted, too-large and over-budget files and says why", () => {
    const res = selectDiffs(
      [
        diff({ new_path: "package-lock.json", diff: "@@ -1 +1 @@\n+x" }),
        diff({ new_path: "gone.ts", deleted_file: true, diff: "@@ -1 +0,0 @@\n-x" }),
        diff({ new_path: "big.ts", too_large: true }),
        diff({ new_path: "ok.ts", diff: "@@ -1 +1 @@\n+short" }),
        diff({ new_path: "huge.ts", diff: "@@ -1 +1 @@\n+" + "x".repeat(500) }),
      ],
      DEFAULT_IGNORE,
      300,
    );
    expect(res.files.map((f) => f.newPath)).toEqual(["ok.ts"]);
    expect(res.skipped.map((s) => s.path)).toEqual(["package-lock.json", "gone.ts", "big.ts", "huge.ts"]);
  });
});

describe("routeHook", () => {
  const opts = { botUsername: "review-bot", reviewDrafts: false };
  const mrHook = (attrs: object, extra: object = {}) => ({
    object_kind: "merge_request" as const,
    user: { username: "alice" },
    project: { id: 7 },
    object_attributes: { iid: 3, last_commit: { id: "abc" }, ...attrs },
    ...extra,
  });

  it("queues a review when an MR is opened", () => {
    expect(routeHook(mrHook({ action: "open" }), opts)).toEqual({
      jobs: [{ kind: "review", projectId: 7, mrIid: 3, headSha: "abc" }],
    });
  });
  it("queues on new commits but not on a title edit", () => {
    expect("jobs" in routeHook(mrHook({ action: "update", oldrev: "old" }), opts)).toBe(true);
    expect("ignored" in routeHook(mrHook({ action: "update" }), opts)).toBe(true);
  });
  it("skips drafts, and queues when a draft is marked ready", () => {
    expect("ignored" in routeHook(mrHook({ action: "open", draft: true }), opts)).toBe(true);
    const ready = mrHook({ action: "update", draft: false }, { changes: { draft: { previous: true, current: false } } });
    expect("jobs" in routeHook(ready, opts)).toBe(true);
  });
  it("queues post-merge work on merge, and ignores close and events caused by the bot", () => {
    expect(routeHook(mrHook({ action: "merge" }), opts)).toEqual({ jobs: [{ kind: "postmerge_mr", projectId: 7, mrIid: 3 }] });
    expect("ignored" in routeHook(mrHook({ action: "close" }), opts)).toBe(true);
    expect("ignored" in routeHook({ ...mrHook({ action: "open" }), user: { username: "review-bot" } }, opts)).toBe(true);
  });
  it("turns '@bot review' comments into a forced review, ignoring the bot's own comments", () => {
    const note = (user: string, text: string) => ({
      object_kind: "note" as const,
      user: { username: user },
      project: { id: 7 },
      object_attributes: { id: 99, note: text, noteable_type: "MergeRequest" },
      merge_request: { iid: 3, last_commit: { id: "abc" } },
    });
    const r = routeHook(note("alice", "hey @review-bot review please"), opts);
    expect(r).toMatchObject({ jobs: [{ kind: "review", dedupeSuffix: "note-99", payload: { manual: true } }] });
    expect("ignored" in routeHook(note("review-bot", "@review-bot review"), opts)).toBe(true);
    expect("ignored" in routeHook(note("alice", "looks good"), opts)).toBe(true);
  });
});

describe("parseCommand", () => {
  it("accepts @mention and /bot forms, case-insensitive", () => {
    expect(parseCommand("@Review-Bot REVIEW", "review-bot")).toBe("review");
    expect(parseCommand("/bot review", "review-bot")).toBe("review");
    expect(parseCommand("email@review-bot review", "review-bot")).toBeNull();
    expect(parseCommand("@review-bot dance", "review-bot")).toBeNull();
  });
});

describe("Queue", () => {
  it("dedupes identical work, claims in order and retries with backoff", () => {
    const q = new Queue(openDb(":memory:"));
    expect(q.enqueue({ kind: "review", projectId: 1, mrIid: 2, headSha: "s" })).toBe(true);
    expect(q.enqueue({ kind: "review", projectId: 1, mrIid: 2, headSha: "s" })).toBe(false);
    expect(q.enqueue({ kind: "review", projectId: 1, mrIid: 2, headSha: "s", dedupeSuffix: "note-1" })).toBe(true);

    const job = q.claim()!;
    expect(job.attempts).toBe(1);
    expect(q.fail(job, "boom")).toBe(true); // re-queued, but scheduled in the future
    expect(q.claim()?.id).not.toBe(job.id);
    expect(q.fail({ ...job, attempts: 3 }, "boom")).toBe(false);
    expect(q.fail(job, "bad request", false)).toBe(false);
  });
});

describe("review rendering", () => {
  const f = {
    path: "a.ts",
    line: 3,
    severity: "major" as const,
    category: "bug" as const,
    title: "Off by one",
    body: "Loop skips the last item.",
    suggestion: "for (let i = 0; i <= n; i++) {",
  };
  it("adds a one-line GitLab suggestion, but never a multi-line or fenced one", () => {
    expect(renderInlineBody(f)).toContain("```suggestion:-0+0\nfor (let i = 0; i <= n; i++) {\n```");
    expect(renderInlineBody({ ...f, suggestion: "a\nb" })).not.toContain("suggestion:");
    expect(renderInlineBody({ ...f, suggestion: null })).not.toContain("suggestion:");
  });
  it("fingerprints by path and title, and filters by severity", () => {
    expect(fingerprint(f)).toBe(fingerprint({ ...f, line: 99, body: "other" }));
    expect(severityAtLeast("major", "minor")).toBe(true);
    expect(severityAtLeast("nit", "minor")).toBe(false);
  });
});
