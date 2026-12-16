import { expect, it, onTestFinished, vi } from "vitest";
import type { Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import type { GitLabClient } from "../src/gitlab/client.js";
import { commandJob } from "../src/gitlab/events.js";
import { Poller } from "../src/poller.js";
import { Queue } from "../src/queue.js";
import { buildServer } from "../src/server.js";

const review = { kind: "review", projectId: 7, mrIid: 3, headSha: "abc", targetBranch: "main" } as const;
const opened = {
  object_kind: "merge_request", project: { id: 7 },
  object_attributes: { iid: 3, action: "open", last_commit: { id: review.headSha } },
};

function fixture(backfill = true) {
  const db = openDb(":memory:");
  const queue = new Queue(db);
  const webhookSecret = "test-webhook-secret";
  const app = buildServer({ db, queue, webhookSecret, botUsername: "bot", reviewDrafts: false, logLevel: "silent" });
  const mr = { project_id: 7, iid: 3, sha: String(review.headSha), target_branch: "main", draft: false };
  const gitlab = {
    getProjectId: async () => 7,
    getProject: async () => ({ default_branch: "main" }),
    listOpenMergeRequests: async () => [mr],
    listMergedMergeRequests: async () => [],
    listNotes: async () => [],
    listPipelines: async () => [],
    listTags: async () => [],
  } as unknown as GitLabClient;
  const config = { POLL_PROJECTS: ["7"], POLL_BACKFILL: backfill, POLL_INTERVAL_SECONDS: 3600, REVIEW_DRAFTS: false } as Config;
  const poller = new Poller(config, db, gitlab, queue, "bot", app.log);
  onTestFinished(async () => {
    await poller.stop();
    await app.close();
    db.close();
  });
  const send = (uuid: string, payload: object) => app.inject({
    method: "POST", url: "/webhooks/gitlab", payload,
    headers: { "x-gitlab-token": webhookSecret, "x-gitlab-event-uuid": uuid },
  });
  return { db, queue, send, mr, poller, poll: () => poller.pollProject("7") };
}

it("rolls back the delivery receipt and the first job if the second enqueue fails", async () => {
  const { db, queue, send } = fixture();
  const payload = {
    object_kind: "pipeline", project: { id: 7, default_branch: "main" },
    object_attributes: { id: 8, ref: "main", sha: "abc", status: "success" },
  };
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON jobs WHEN new.kind = 'postmerge_pipeline'
           BEGIN SELECT RAISE(ABORT, 'simulated queue error'); END`);
  expect((await send("1", payload)).statusCode).toBe(500);
  expect(queue.claim()).toBeUndefined();
  expect(db.prepare("SELECT * FROM webhook_deliveries").all()).toEqual([]);
  db.exec("DROP TRIGGER fail_second");
  expect((await send("1", payload)).json()).toEqual({ status: "queued" });
  expect((await send("1", payload)).json()).toEqual({ status: "duplicate delivery" });
  expect(queue.claim()?.kind).toBe("e2e_report");
  expect(queue.claim()?.kind).toBe("postmerge_pipeline");
  expect(queue.claim()).toBeUndefined();
});

it("only advances poll state after the review is durable", async () => {
  const { db, poll, queue } = fixture();
  vi.spyOn(queue, "enqueue").mockImplementationOnce(() => { throw new Error("busy"); });
  await expect(poll()).rejects.toThrow("busy");
  expect(db.prepare("SELECT * FROM poll_state").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM poll_cursor").all()).toEqual([]);
  await poll();
  expect(queue.claim()).toMatchObject({ head_sha: "abc", target_branch: "main" });
});

it.each(["hook", "poll"])("merges both sources when the hook omits the target, %s first", async (first) => {
  const { db, send, poll, queue, mr } = fixture();
  if (first === "hook") await send("1", opened);
  await poll();
  if (first === "poll") await send("1", opened);
  const firstJob = queue.claim()!;
  expect(firstJob.target_branch).toBe("main");
  queue.finish(firstJob.id, "done");
  expect(queue.claim()).toBeUndefined();

  mr.target_branch = "release";
  const retarget = {
    ...opened, object_attributes: { ...opened.object_attributes, action: "update" },
    changes: { target_branch: { previous: "main", current: "release" } },
  };
  if (first === "hook") await send("2", retarget);
  await poll();
  if (first === "poll") await send("2", retarget);
  const second = queue.claim()!;
  expect(second.target_branch).toBe("release");
  queue.finish(second.id, "done");
  expect(queue.claim()).toBeUndefined();

  mr.target_branch = "main";
  await poll();
  await poll();
  expect(queue.claim()?.target_branch).toBe("main");
  expect(db.prepare("SELECT * FROM jobs").all()).toHaveLength(3);
});

it("queues an explicit retarget even if the previous webhook omitted the target", async () => {
  const { send, queue } = fixture();
  await send("1", opened);
  queue.finish(queue.claim()!.id, "done");
  const switched = {
    ...opened, object_attributes: { ...opened.object_attributes, action: "update", target_branch: "release" },
    changes: { target_branch: { previous: "main", current: "release" } },
  };
  expect((await send("2", switched)).json()).toEqual({ status: "queued" });
  expect((await send("3", switched)).json()).toEqual({ status: "already queued" });
  expect(queue.claim()?.target_branch).toBe("release");
});

it("resumes skipped draft and closed jobs without backfilling baseline or terminal skips", async () => {
  const { mr, queue, poll, send } = fixture(false);
  await poll();
  await poll();
  expect(queue.claim()).toBeUndefined();
  mr.sha = "def";
  await poll();
  const first = queue.claim()!;
  queue.finish(first.id, "skipped", "draft MR");
  await send("ready", {
    ...opened, object_attributes: { iid: mr.iid, action: "update", last_commit: { id: mr.sha } },
    changes: { draft: { previous: true, current: false } },
  });
  expect(queue.claim()).toMatchObject({ id: first.id, attempts: 1 });
  queue.finish(first.id, "skipped", "MR is closed");
  await poll();
  expect(queue.claim()).toMatchObject({ id: first.id, attempts: 1 });
  queue.finish(first.id, "skipped", "no reviewable files");
  await poll();
  expect(queue.claim()).toBeUndefined();
});

it("serializes automatic and manual reviews by project and MR, without blocking unrelated work", () => {
  const { queue } = fixture();
  queue.enqueue(review);
  queue.enqueue({ ...review, headSha: "def" });
  const manual = commandJob({ cmd: "review", args: "" }, 7, 3, null, 8, "user");
  expect(queue.enqueue(manual)).toBe(true);
  expect(queue.enqueue({ ...manual, headSha: "def" })).toBe(false);
  queue.enqueue({ ...review, mrIid: 4 });
  queue.enqueue({ ...review, projectId: 8 });
  queue.enqueue({ ...review, kind: "postmerge_mr" });
  const first = queue.claim()!;
  expect(first.head_sha).toBe("abc");
  expect(queue.claim()?.mr_iid).toBe(4);
  expect(queue.claim()?.project_id).toBe(8);
  expect(queue.claim()?.kind).toBe("postmerge_mr");
  expect(queue.claim()).toBeUndefined();
  queue.finish(first.id, "skipped", "superseded review");
  const second = queue.claim()!;
  expect(second.head_sha).toBe("def");
  expect(queue.claim()).toBeUndefined();
  queue.finish(second.id, "done");
  expect(JSON.parse(queue.claim()!.payload)).toMatchObject({ manual: true });
});

it.each(["done", "skipped", "failed"] as const)("preserves results only until %s", (status) => {
  const { queue, db } = fixture();
  queue.enqueue(review);
  const job = queue.claim()!;
  db.prepare("UPDATE jobs SET review_result = 'saved' WHERE id = ?").run(job.id);
  expect(queue.fail(job, "GitLab busy", true, 10_000)).toBe(true);
  expect(db.prepare("SELECT unixepoch(run_after)-unixepoch(updated_at) AS delay FROM jobs").get()).toEqual({ delay: 10 });
  db.prepare("UPDATE jobs SET run_after = datetime('now')").run();
  const next = queue.claim()!;
  expect(next.review_result).toBe("saved");
  if (status === "failed") expect(queue.fail(next, "permanent", false)).toBe(false);
  else queue.finish(next.id, status);
  expect(db.prepare("SELECT status, review_result FROM jobs").get()).toEqual({ status, review_result: null });
});

it("interrupts the poll interval during shutdown", async () => {
  const { poller, db } = fixture();
  poller.start();
  await vi.waitFor(() => expect(db.prepare("SELECT * FROM poll_cursor").all()).toHaveLength(3));
  await poller.stop();
}, 2000);

it("binds an unclaimed targetless job to the old target when a retarget arrives", async () => {
  const { send, queue } = fixture();
  await send("open", opened);
  await send("retarget", { ...opened, object_attributes: { ...opened.object_attributes, action: "update" },
    changes: { target_branch: { previous: "main", current: "release" } } });
  const first = queue.claim()!;
  expect(first.target_branch).toBe("main");
  queue.finish(first.id, "skipped", "superseded review");
  expect(queue.claim()?.target_branch).toBe("release");
});
