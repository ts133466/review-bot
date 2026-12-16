import { expect, it, onTestFinished, vi } from "vitest";
import { createAiClients, type AiProvider, type StructuredRequest } from "../src/ai/index.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import type { GitLabClient } from "../src/gitlab/client.js";
import { commandJob } from "../src/gitlab/events.js";
import { Poller } from "../src/poller.js";
import { Queue } from "../src/queue.js";
import { buildServer } from "../src/server.js";
import { Worker } from "../src/worker.js";

const env = {
  GITLAB_URL: "https://gitlab.invalid", GITLAB_TOKEN: "fixture", GITLAB_WEBHOOK_SECRET: "fixture-secret-0123",
};
const restricted = { BOT_REVIEW_ONLY: "true", BOT_ALLOWED_PROJECTS: "7,12" };
const mrEvent = (id: number, action = "open") => ({
  object_kind: "merge_request", project: { id },
  object_attributes: { iid: 3, action, last_commit: { id: "head" }, target_branch: "main" },
});
const command = (id: number, note: string) => ({
  object_kind: "note", project: { id }, user: { username: "alice" }, merge_request: { iid: 3 },
  object_attributes: { id: 11, noteable_type: "MergeRequest", note },
});

function fixture(policy: NodeJS.ProcessEnv = restricted) {
  const config = loadConfig({ ...env, POLL_BACKFILL: "true", ...policy });
  const db = openDb(":memory:");
  const queue = new Queue(db, config);
  const app = buildServer({
    db, queue, webhookSecret: config.GITLAB_WEBHOOK_SECRET, botUsername: "bot", reviewDrafts: false, logLevel: "silent",
  });
  onTestFinished(async () => {
    await app.close();
    db.close();
  });
  async function send(payload: object) {
    const response = await app.inject({
      method: "POST", url: "/webhooks/gitlab", headers: { "x-gitlab-token": config.GITLAB_WEBHOOK_SECRET }, payload,
    });
    expect(response.statusCode).toBe(200);
    return response.json().status;
  }
  return { config, db, queue, send, log: app.log };
}

it("keeps existing installations unrestricted when both controls are absent", async () => {
  const { config, send, queue } = fixture({});
  expect(config.BOT_REVIEW_ONLY).toBe(false);
  expect(await send(command(99, "@bot retest"))).toBe("queued");
  expect(queue.claim()).toMatchObject({ project_id: 99, kind: "e2e_run" });
});

it("starts in review-only mode without credentials for disabled tasks", () => {
  const config = loadConfig({
    ...env, ...restricted, REVIEW_PROVIDER: "ollama", REVIEW_MODEL: "fixture",
    E2E_PROVIDER: "openai", CHANGELOG_PROVIDER: "xai",
  });
  expect(createAiClients(config, {}).review.provider).toBe("ollama");
});

it.each(["", " ", "7,", "7,,12", "team/app", "7,abc", "0", "-1", "1.5", "1e3", "9007199254740993"])(
  "rejects an invalid project list %j instead of allowing unintended projects", value => {
    expect(() => loadConfig({ ...env, BOT_ALLOWED_PROJECTS: value })).toThrow(/BOT_ALLOWED_PROJECTS/);
  },
);

it("acknowledges blocked events without creating jobs and allows both forms of review", async () => {
  const { send, queue, db } = fixture();
  const blocked = [
    mrEvent(99), command(99, "@bot review"), mrEvent(7, "merge"),
    command(7, "@bot retest"), command(12, "/bot changelog skip"),
    { object_kind: "tag_push", project: { id: 12 }, ref: "refs/tags/v1", after: "abc" },
    { object_kind: "pipeline", project: { id: 7, default_branch: "main" },
      object_attributes: { id: 42, ref: "main", sha: "abc", status: "success" } },
  ];
  for (const event of blocked) expect(await send(event)).toBe("ignored");
  expect(db.prepare("SELECT * FROM jobs").all()).toHaveLength(0);
  expect(await send(mrEvent(7))).toBe("queued");
  expect(await send(command(12, "@bot review"))).toBe("queued");
  expect(queue.claim()).toMatchObject({ project_id: 7, kind: "review", head_sha: "head" });
  const manual = queue.claim()!;
  expect(manual).toMatchObject({ project_id: 12, kind: "review" });
  expect(JSON.parse(manual.payload)).toMatchObject({ manual: true, requestedBy: "alice" });
  expect(queue.claim()).toBeUndefined();
});

it("enforces the project list even with other bot tasks enabled", () => {
  const { queue } = fixture({ BOT_ALLOWED_PROJECTS: "7,12" });
  const job = { kind: "postmerge_mr", mrIid: 3 } as const;
  expect(queue.enqueue({ ...job, projectId: 99 })).toBe(false);
  expect(queue.enqueue({ ...job, projectId: 12 })).toBe(true);
});

it("publishes both automatic and requested reviews for permitted projects", async () => {
  const { db, config, queue, send, log } = fixture();
  await send(mrEvent(7));
  await send(command(12, "@bot review"));
  const createNote = vi.fn();
  const gitlab = {
    getMergeRequest: async (project_id: number, iid: number) => ({
      project_id, iid, state: "opened", title: "Fixture", sha: "head", target_branch: "main", source_branch: "topic",
      diff_refs: { start_sha: "start", base_sha: "base", head_sha: "head" },
    }),
    getRawFile: async () => null,
    listMergeRequestDiffs: async () => [{ old_path: "a.ts", new_path: "a.ts", diff: "@@ -0,0 +1 @@\n+line\n" }],
    listNotes: async () => [], createNote,
  } as unknown as GitLabClient;
  const provider: AiProvider = {
    provider: "ollama", model: "fixture",
    async generate<T>(req: StructuredRequest<T>) {
      req.beforeRequest?.();
      const data = req.schema.parse({ summary: "Reviewed.", risk: "low", findings: [] });
      return { data, model: this.model, usage: { input: 1, output: 1 } };
    },
  };
  const worker = new Worker(queue, {
    db, gitlab, config, log, botUsername: "bot", ai: { review: provider, e2e: provider, changelog: provider },
  }, 1);
  worker.start(2);
  await worker.stop();
  expect(createNote).toHaveBeenCalledTimes(2);
  for (const project of [7, 12]) expect(createNote).toHaveBeenCalledWith(project, 3, expect.stringContaining("Reviewed."));
});

it("checks resolved project IDs and polls only open MRs and review commands in review-only mode", async () => {
  const { db, config, queue, log } = fixture();
  const gitlab = {
    getProjectId: vi.fn(async (key: string) => key === "team/blocked" ? 99 : 7),
    getProject: vi.fn(async () => ({ default_branch: "main" })),
    listOpenMergeRequests: vi.fn(async () => [{ project_id: 7, iid: 3, sha: "head", target_branch: "main" }]),
    listNotes: vi.fn(async () => ["@bot review", "@bot retest", "/bot changelog skip"].map((body, id) =>
      ({ body, id: id + 1, author: { username: "alice" }, created_at: new Date().toISOString() }))),
    listMergedMergeRequests: vi.fn(async () => []),
    listPipelines: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
  };
  const poller = new Poller(config, db, gitlab as unknown as GitLabClient, queue, "bot", log);
  await poller.pollProject("team/blocked");
  expect(gitlab.getProjectId).toHaveBeenCalledWith("team/blocked");
  expect(gitlab.getProject).not.toHaveBeenCalled();
  expect(gitlab.listOpenMergeRequests).not.toHaveBeenCalled();
  expect(db.prepare("SELECT * FROM poll_cursor").all()).toHaveLength(0);

  // The second poll exercises command scans and paths that require a previous cursor.
  await poller.pollProject("team/allowed");
  await poller.pollProject("team/allowed");
  expect(gitlab.listMergedMergeRequests).not.toHaveBeenCalled();
  expect(gitlab.listPipelines).not.toHaveBeenCalled();
  expect(gitlab.listTags).not.toHaveBeenCalled();
  const jobs = db.prepare("SELECT kind, payload FROM jobs ORDER BY id").all() as { kind: string; payload: string }[];
  expect(jobs.map(job => job.kind)).toEqual(["review", "review"]);
  expect(jobs.map(job => JSON.parse(job.payload).manual === true)).toEqual([false, true]);
});

it("skips previously queued work under a stricter host policy before calling GitLab or AI", async () => {
  const { db, queue, config, log } = fixture();
  const oldQueue = new Queue(db);
  oldQueue.enqueue({ kind: "review", projectId: 99, mrIid: 1, headSha: "head" });
  oldQueue.enqueue(commandJob({ cmd: "review", args: "" }, 99, 2, null, 11, "alice"));
  oldQueue.enqueue(commandJob({ cmd: "retest", args: "" }, 7, 3, null, 12, "alice"));
  oldQueue.enqueue({ kind: "release_notes", projectId: 12, mrIid: 0, payload: { tag: "v1" } });
  const externalCall = vi.fn((): never => { throw new Error("Unexpected external call"); });
  const gitlab = new Proxy({} as GitLabClient, { get: () => externalCall });
  const provider = { provider: "fixture", model: "fixture", generate: externalCall };
  const worker = new Worker(queue, {
    db, gitlab, config, log, botUsername: "bot", ai: { review: provider, e2e: provider, changelog: provider },
  }, 1);
  worker.start(4);
  await worker.stop();
  expect(externalCall).not.toHaveBeenCalled();
  expect(db.prepare("SELECT status FROM jobs").pluck().all()).toEqual(["skipped", "skipped", "skipped", "skipped"]);
});
