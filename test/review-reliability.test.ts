import Fastify from "fastify";
import { expect, it, onTestFinished, vi } from "vitest";
import { AiError, type AiProvider, type StructuredRequest } from "../src/ai/types.js";
import type { Review } from "../src/bots/review/llm.js";
import { MARKERS } from "../src/bots/shared.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { GitLabError, type GitLabClient, type MergeRequest, type MrDiff } from "../src/gitlab/client.js";
import { MAX_ATTEMPTS, Queue } from "../src/queue.js";
import { Worker } from "../src/worker.js";

const log = Fastify().log;
const sha = "a".repeat(40);
const refs = { base_sha: "b".repeat(40), head_sha: sha, start_sha: "c".repeat(40) };
const review: Review = {
  summary: "Changes the discount calculation.", risk: "medium",
  findings: [{
    path: "price.ts", line: 1, severity: "major", category: "bug", title: "Negative total",
    body: "Clamp the total at zero.", suggestion: null,
  }],
};

function fixture(manual = false) {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const queue = new Queue(db);
  const config = loadConfig({
    GITLAB_URL: "https://gitlab.invalid", GITLAB_TOKEN: "fake", GITLAB_WEBHOOK_SECRET: "fake-secret-0123456",
  });
  const mr: MergeRequest = {
    id: 73, project_id: 7, iid: 3, sha, diff_refs: { ...refs }, state: "opened", draft: false,
    title: "Apply discounts", description: "private description", source_branch: "feature", target_branch: "main",
    web_url: "", updated_at: "", author: { username: "alice" },
  };
  const diff: MrDiff = {
    old_path: "price.ts", new_path: "price.ts", deleted_file: false, renamed_file: false, new_file: false,
    diff: "@@ -1 +1 @@\n-return total;\n+return total - discount;\n",
  };
  const notes = [{ id: 9, body: MARKERS.review + "\nPrevious summary", author: { username: "bot" } }];
  const gitlab = {
    // A GitLab response is a snapshot. Changes to the live MR must not mutate an earlier response.
    getMergeRequest: vi.fn(async () => structuredClone(mr)),
    getRawFile: vi.fn(async (): Promise<string | null> => null),
    listMergeRequestDiffs: vi.fn(async () => [diff]),
    createInlineDiscussion: vi.fn<GitLabClient["createInlineDiscussion"]>(),
    listNotes: vi.fn(async () => notes),
    updateNote: vi.fn<GitLabClient["updateNote"]>(),
    createNote: vi.fn<GitLabClient["createNote"]>(),
  };
  const generate = vi.fn(async (_input: StructuredRequest<unknown>) => review);
  const provider: AiProvider = {
    provider: "openai", model: "test-model",
    async generate<T>(req: StructuredRequest<T>) {
      const data = req.schema.parse(await generate(req));
      return { data, model: this.model, usage: { input: 100, output: 20 } };
    },
  };
  queue.enqueue({
    kind: "review", projectId: mr.project_id, mrIid: mr.iid,
    ...(manual ? { dedupeSuffix: "note-2", payload: { manual: true } } : { headSha: sha, targetBranch: "main" }),
  });

  // start claims one job synchronously. stop drains that attempt without polling or wall-clock sleeps.
  async function run() {
    const worker = new Worker(queue, {
      db, config, log, gitlab: gitlab as unknown as GitLabClient, botUsername: "bot",
      ai: { review: provider, e2e: provider, changelog: provider },
    });
    worker.start(1);
    await worker.stop();
    return db.prepare(`SELECT status, attempts, review_result, last_error, run_after > updated_at AS deferred
                       FROM jobs`).get() as {
      status: string; attempts: number; review_result: string | null; last_error: string | null; deferred: number;
    };
  }
  function retry() {
    expect(db.prepare("UPDATE jobs SET run_after = datetime('now') WHERE status = 'queued'").run().changes).toBe(1);
    return run();
  }
  function expectNoNotes() {
    expect(gitlab.createNote).not.toHaveBeenCalled();
    expect(gitlab.updateNote).not.toHaveBeenCalled();
  }
  return { mr, diff, notes, gitlab, generate, run, retry, expectNoNotes, config };
}

it.each([null, { ...refs, start_sha: "" }, { ...refs, head_sha: "d".repeat(40) }])(
  "defers a missing, incomplete or stale diff and reviews when it is ready (%#)", async (pending) => {
    const { mr, gitlab, generate, run, retry, expectNoNotes } = fixture();
    mr.diff_refs = pending;
    expect(await run()).toMatchObject({ status: "queued", deferred: 1 });
    expect(gitlab.listMergeRequestDiffs).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expectNoNotes();
    mr.diff_refs = { ...refs };
    expect(await retry()).toMatchObject({ status: "done", review_result: null });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(gitlab.updateNote).toHaveBeenCalledWith(7, 3, 9, expect.stringContaining(review.summary));
  },
);

it("reports a persistently unavailable diff after bounded retries", async () => {
  const { mr, gitlab, generate, run, retry } = fixture();
  mr.diff_refs = null;
  let result = await run();
  for (let i = 1; i < MAX_ATTEMPTS; i++) result = await retry();
  expect(result).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS, review_result: null });
  expect(generate).not.toHaveBeenCalled();
  expect(gitlab.updateNote).toHaveBeenCalledTimes(1);
  expect(gitlab.updateNote.mock.calls[0]?.[3]).toMatch(/diff/i);
});

it.each([
  { change: "push", patch: { sha: "d".repeat(40) } },
  { change: "draft", patch: { draft: true } },
  { change: "retarget", patch: { target_branch: "release" } },
  { change: "close", patch: { state: "closed" } },
])("discards AI results after a mid-review $change", async ({ patch }) => {
  const { mr, gitlab, generate, run, expectNoNotes } = fixture();
  generate.mockImplementationOnce(async () => {
    Object.assign(mr, patch);
    return review;
  });
  expect(await run()).toMatchObject({ status: "skipped", review_result: null });
  expect(generate).toHaveBeenCalledTimes(1);
  expect(gitlab.createInlineDiscussion).not.toHaveBeenCalled();
  expectNoNotes();
});

it.each(["success", "failure"])("rechecks a manual review after listing notes before publishing %s", async (outcome) => {
  const { mr, gitlab, notes, generate, run, expectNoNotes } = fixture(true);
  if (outcome === "failure") generate.mockRejectedValueOnce(new AiError("private details", "invalid_output", false));
  else generate.mockResolvedValueOnce({ ...review, findings: [] });
  gitlab.listNotes.mockImplementationOnce(async () => {
    mr.sha = "d".repeat(40);
    mr.diff_refs = { ...refs, head_sha: mr.sha };
    return notes;
  });
  expect(await run()).toMatchObject({ status: "skipped", review_result: null });
  expect(gitlab.listNotes).toHaveBeenCalledTimes(1);
  expectNoNotes();
});

it("reuses a saved review after a GitLab 503 without duplicating a discussion, then clears it", async () => {
  const { gitlab, generate, run, retry } = fixture();
  gitlab.updateNote.mockRejectedValueOnce(new GitLabError("temporarily unavailable", 503));
  const first = await run();
  expect(first).toMatchObject({ status: "queued", deferred: 1 });
  expect(first.review_result).toContain(review.summary);
  expect(first.review_result).not.toContain("private description");
  expect(await retry()).toMatchObject({ status: "done", attempts: 2, review_result: null });
  expect(generate).toHaveBeenCalledTimes(1);
  expect(gitlab.createInlineDiscussion).toHaveBeenCalledTimes(1);
  expect(gitlab.updateNote).toHaveBeenCalledTimes(2);
  expect(gitlab.updateNote.mock.calls[1]?.[3]).toContain(review.summary);
});

it("invalidates a saved review when repository instructions change", async () => {
  const { gitlab, generate, run, retry } = fixture();
  gitlab.updateNote.mockRejectedValueOnce(new GitLabError("temporarily unavailable", 503));
  expect((await run()).review_result).toContain(review.summary);
  gitlab.getRawFile.mockResolvedValue("review: { instructions: 'Money is in cents.' }");
  generate.mockResolvedValueOnce({ ...review, summary: "Updated assessment" });
  expect(await retry()).toMatchObject({ status: "done", review_result: null });
  expect(generate).toHaveBeenCalledTimes(2);
  expect(gitlab.updateNote.mock.calls[1]?.[3]).toContain("Updated assessment");
});

it("honors disabled reviews even when a user asks for one", async () => {
  const { gitlab, generate, run, expectNoNotes } = fixture(true);
  gitlab.getRawFile.mockResolvedValue("review: { enabled: false }");
  expect(await run()).toMatchObject({ status: "skipped", last_error: expect.stringContaining("disabled") });
  expect(gitlab.listMergeRequestDiffs).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
  expectNoNotes();
});

it("reports invalid policy without including its contents or sending code to AI", async () => {
  const { gitlab, generate, run } = fixture();
  gitlab.getRawFile.mockResolvedValue("review: { allowed_providers: [private-value] }");
  const result = await run();
  expect(result.status).toBe("failed");
  expect(result.last_error).not.toContain("private-value");
  expect(generate).not.toHaveBeenCalled();
  const message = gitlab.updateNote.mock.calls[0]?.[3];
  expect(message).toContain(".gitlab-bot.yml");
  expect(message).not.toContain("private-value");
});

it("shows incomplete coverage before risk and excludes ignored files from the denominator", async () => {
  const { diff, gitlab, run } = fixture();
  gitlab.listNotes.mockResolvedValue([]);
  gitlab.listMergeRequestDiffs.mockResolvedValue([
    diff,
    { ...diff, old_path: "migrate.sql", new_path: "migrate.sql", collapsed: true, diff: "" },
    { ...diff, old_path: "package-lock.json", new_path: "package-lock.json" },
  ]);
  expect((await run()).status).toBe("done");
  const summary = gitlab.createNote.mock.calls[0]?.[2];
  expect(summary).toMatch(/Partial review.*1\/2[^]*Risk in reviewed files/);
  expect(summary).toContain("migrate.sql");
});

it("preserves the inline comment cap across a failed summary and retry", async () => {
  const { gitlab, generate, run, retry, config } = fixture();
  config.REVIEW_MAX_COMMENTS = 1;
  generate.mockResolvedValue({ ...review, findings: [
    review.findings[0]!, { ...review.findings[0]!, title: "Second finding" },
  ] });
  gitlab.updateNote.mockRejectedValueOnce(new GitLabError("busy", 503));
  expect((await run()).status).toBe("queued");
  expect((await retry()).status).toBe("done");
  expect(generate).toHaveBeenCalledTimes(1);
  expect(gitlab.createInlineDiscussion).toHaveBeenCalledTimes(1);
  expect(gitlab.updateNote.mock.calls[1]?.[3]).toContain("Second finding");
});
