/**
 * The e2e bot end to end, with fake GitLab and Claude servers:
 * default-branch history -> failed MR pipeline report with analysis -> "@bot retest" -> passing rerun.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { aiFor } from "./helpers.js";
import { openDb } from "../src/db.js";
import { GitLabClient } from "../src/gitlab/client.js";
import { Queue } from "../src/queue.js";
import { buildServer } from "../src/server.js";
import { Worker } from "../src/worker.js";

const SECRET = "test-secret-0123456789";
const SHA = "f".repeat(40);

// ---- fake GitLab state ----
type J = { id: number; name: string; status: string };
const pipelines: Record<number, { ref: string; sha: string; status: string; finished_at: string; jobs: J[]; report: object; logs?: Record<number, string> }> = {};
const notes: { id: number; body: string; author: string }[] = [];
const retried: number[] = [];

const suite = (status: "failed" | "success") => ({
  total_time: 1, total_count: 2,
  test_suites: [{
    name: "e2e-playwright", total_time: 1, total_count: 2, success_count: 0, failed_count: 0, skipped_count: 0, error_count: 0,
    test_cases: [
      { classname: "checkout.spec.ts", name: "applies discount", status, execution_time: 3, system_output: status === "failed" ? "expect(received).toHaveText(expected)\nExpected: \"$90.00\"\nReceived: \"$100.00\"" : null, stack_trace: null, file: "tests/checkout.spec.ts" },
      { classname: "login.spec.ts", name: "logs in", status: "success", execution_time: 1, system_output: null },
    ],
  }],
});

pipelines[40] = { ref: "main", sha: "m".repeat(40), status: "failed", finished_at: "2026-12-11T09:00:00Z", jobs: [{ id: 400, name: "e2e-playwright", status: "failed" }], report: suite("failed") };
pipelines[55] = {
  ref: "refs/merge-requests/3/head", sha: SHA, status: "failed", finished_at: "2026-12-12T10:00:00Z",
  jobs: [{ id: 550, name: "unit", status: "success" }, { id: 551, name: "e2e-playwright", status: "failed" }],
  report: suite("failed"),
  logs: { 551: "\x1b[32mRunning 2 tests\x1b[0m\n  ✘ checkout.spec.ts:12 applies discount (3.1s)\n1 failed" },
};
pipelines[60] = { ref: "refs/merge-requests/3/head", sha: SHA, status: "success", finished_at: "2026-12-12T10:05:00Z", jobs: [{ id: 600, name: "build", status: "success" }], report: { total_time: 0, total_count: 0, test_suites: [] } };

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s ? JSON.parse(s) : undefined));
  });
}
const json = (res: ServerResponse, data: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));

const fakeGitLab = createServer(async (req, res) => {
  const p = new URL(req.url!, "http://x").pathname.replace("/api/v4", "");
  let m: RegExpMatchArray | null;
  if (p === "/user") return json(res, { id: 1, username: "review-bot" });
  if (p === "/projects/7") return json(res, { id: 7, path_with_namespace: "team/app", default_branch: "main", web_url: "" });
  if ((m = p.match(/^\/projects\/7\/pipelines\/(\d+)$/))) {
    const pl = pipelines[Number(m[1])]!;
    return json(res, { id: Number(m[1]), project_id: 7, sha: pl.sha, ref: pl.ref, status: pl.status, web_url: `http://gl/p/${m[1]}`, updated_at: pl.finished_at, finished_at: pl.finished_at, duration: 95 });
  }
  if ((m = p.match(/^\/projects\/7\/pipelines\/(\d+)\/jobs$/)))
    return json(res, pipelines[Number(m[1])]!.jobs.map((j) => ({ ...j, stage: "test", web_url: `http://gl/j/${j.id}`, allow_failure: false, duration: 30 })));
  if ((m = p.match(/^\/projects\/7\/pipelines\/(\d+)\/test_report$/))) return json(res, pipelines[Number(m[1])]!.report);
  if ((m = p.match(/^\/projects\/7\/jobs\/(\d+)\/trace$/))) {
    const log = Object.values(pipelines).map((pl) => pl.logs?.[Number(m![1])]).find(Boolean) ?? "";
    return res.writeHead(200, { "content-type": "text/plain" }).end(log);
  }
  if ((m = p.match(/^\/projects\/7\/jobs\/(\d+)\/retry$/))) { retried.push(Number(m[1])); return json(res, { id: 999 }); }
  if (p === "/projects/7/merge_requests/3")
    return json(res, {
      id: 100, iid: 3, project_id: 7, title: "Discount rounding", description: "", state: "opened", draft: false, sha: SHA,
      source_branch: "feat", target_branch: "main", web_url: "", updated_at: "", author: { username: "alice" },
      diff_refs: { base_sha: "b".repeat(40), head_sha: SHA, start_sha: "c".repeat(40) },
      head_pipeline: { id: 55, sha: SHA, status: pipelines[55]!.status, web_url: "http://gl/p/55" },
    });
  if (p === "/projects/7/merge_requests/3/diffs")
    return json(res, [{ old_path: "src/discount.ts", new_path: "src/discount.ts", new_file: false, renamed_file: false, deleted_file: false, diff: "@@ -1,1 +1,1 @@\n-export const rate = 0.1;\n+export const rate = 0;\n" }]);
  if (p === "/projects/7/repository/files/.gitlab-bot.yml/raw") return json(res, { message: "404" }, 404);
  if (p === "/projects/7/merge_requests/3/notes" && req.method === "GET")
    return json(res, [...notes].reverse().map((n) => ({ id: n.id, body: n.body, system: false, created_at: "", author: { username: n.author } })));
  if (p === "/projects/7/merge_requests/3/notes" && req.method === "POST") {
    notes.push({ id: notes.length + 1, body: (await readBody(req)).body, author: "review-bot" });
    return json(res, { id: notes.length });
  }
  if ((m = p.match(/^\/projects\/7\/merge_requests\/3\/notes\/(\d+)$/)) && req.method === "PUT") {
    notes.find((n) => n.id === Number(m![1]))!.body = (await readBody(req)).body;
    return json(res, { id: Number(m[1]) });
  }
  json(res, { message: `no route ${p}` }, 404);
});

const claudeRequests: any[] = [];
const fakeClaude = createServer(async (req, res) => {
  claudeRequests.push(await readBody(req));
  const triage = {
    overall: "The discount test fails because this MR sets the discount rate to 0.",
    failures: [{ id: "F1", cause: "mr_change", confidence: "high", explanation: "src/discount.ts line 1 changed rate from 0.1 to 0; the test expects $90.00.", suggested_fix: "Restore rate = 0.1 or update the expected price." }],
  };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", { message: { id: "msg_2", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 900, output_tokens: 0 } } });
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: JSON.stringify(triage) } });
  ev("content_block_stop", { index: 0 });
  ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 200 } });
  ev("message_stop", {});
  res.end();
});

const listen = (s: ReturnType<typeof createServer>) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
let gitlabUrl = "";
let claudeUrl = "";
beforeAll(async () => {
  gitlabUrl = await listen(fakeGitLab);
  claudeUrl = await listen(fakeClaude);
});
afterAll(() => {
  fakeGitLab.close();
  fakeClaude.close();
});

it("reports e2e failures with analysis, reruns on request, and marks the rerun as flaky", async () => {
  const config = loadConfig({ GITLAB_URL: gitlabUrl, GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: SECRET, LOG_LEVEL: "silent" });
  const db = openDb(":memory:");
  const queue = new Queue(db);
  const gitlab = new GitLabClient(config.GITLAB_URL, config.GITLAB_TOKEN);
  const app = buildServer({ db, queue, webhookSecret: SECRET, botUsername: "review-bot", reviewDrafts: false, logLevel: "silent" });
  const ai = aiFor({ provider: "anthropic", model: "claude-opus-5-5", apiKey: "test", baseURL: claudeUrl });
  const worker = new Worker(queue, { config, db, gitlab, ai, botUsername: "review-bot", log: app.log }, 50);

  let n = 0;
  const pipelineHook = (id: number) =>
    app.inject({
      method: "POST", url: "/webhooks/gitlab", headers: { "x-gitlab-token": SECRET, "x-gitlab-event-uuid": `u${n++}` },
      payload: { object_kind: "pipeline", project: { id: 7, default_branch: "main" }, object_attributes: { id, ref: pipelines[id]!.ref, sha: pipelines[id]!.sha, status: pipelines[id]!.status, finished_at: pipelines[id]!.finished_at } },
    });
  const drain = async () => {
    worker.start(1);
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      const busy = db.prepare(`SELECT COUNT(*) AS c FROM jobs WHERE status IN ('queued', 'running')`).get() as { c: number };
      if (busy.c === 0) break;
    }
    await worker.stop();
  };
  const e2eNote = () => notes.find((x) => x.body.includes("gitlab-bots:e2e-report"))?.body ?? "";

  // 1. A failure on the default branch is recorded as history, with no comment anywhere.
  await pipelineHook(40);
  await drain();
  expect(notes).toHaveLength(0);

  // 2. The MR pipeline fails: report with Claude's analysis.
  await pipelineHook(55);
  await drain();
  const req = claudeRequests[0];
  expect(req.fallbacks).toBe("default");
  const prompt = req.messages[0].content as string;
  expect(prompt).toContain('<failure id="F1" kind="test" suite="e2e-playwright" job="e2e-playwright" file="tests/checkout.spec.ts">');
  expect(prompt).toContain("failed 1 of its last 1 runs on the default branch");
  expect(prompt).toContain('Received: "$100.00"');
  expect(prompt).toContain("✘ checkout.spec.ts:12 applies discount"); // job log, colour codes stripped
  expect(prompt).not.toContain("\x1b[");
  expect(prompt).toContain("+ export const rate = 0;");

  let report = e2eNote();
  expect(report).toContain("### 🧪 E2E tests — ❌ 1 failure");
  expect(report).toContain("1/2 tests passed · 1 failed · 1m 35s");
  expect(report).toContain("**Likely causes:** 🔧 This MR ×1");
  expect(report).toContain("| F1 | checkout.spec.ts › applies discount <sub>(fails on default branch 1/1)</sub> | 🔧 This MR (high) | [e2e-playwright](http://gl/j/551) |");
  expect(report).toContain("**Next step:** Restore rate = 0.1");

  // The same delivery again (e.g. poller + webhook) does nothing.
  await pipelineHook(55);
  await drain();
  expect(claudeRequests).toHaveLength(1);

  // 3. "@review-bot retest" retries the failed e2e job and replies.
  await app.inject({
    method: "POST", url: "/webhooks/gitlab", headers: { "x-gitlab-token": SECRET },
    payload: { object_kind: "note", user: { username: "alice" }, project: { id: 7 }, object_attributes: { id: 77, note: "@review-bot retest", noteable_type: "MergeRequest" }, merge_request: { iid: 3 } },
  });
  await drain();
  expect(retried).toEqual([551]);
  expect(notes.at(-1)!.body).toContain("@alice 🔁 Rerunning `e2e-playwright` in [pipeline #55]");

  // 4. The retried job passes: same pipeline finishes again -> report updated in place, test flagged flaky.
  Object.assign(pipelines[55]!, { status: "success", finished_at: "2026-12-12T10:20:00Z", report: suite("success") });
  pipelines[55]!.jobs[1]!.status = "success";
  await pipelineHook(55);
  await drain();
  report = e2eNote();
  expect(report).toContain("### 🧪 E2E tests — ✅ Passed");
  expect(report).toContain("🎲 **Flaky on this commit** (failed before, passed now): `applies discount`");
  expect(notes.filter((x) => x.body.includes("gitlab-bots:e2e-report"))).toHaveLength(1);
  expect(claudeRequests).toHaveLength(1); // nothing failed, so no analysis call

  // 5. A pipeline without e2e jobs is skipped quietly.
  const before = notes.length;
  await pipelineHook(60);
  await drain();
  expect(notes.length).toBe(before);
  const last = db.prepare(`SELECT status, last_error FROM jobs ORDER BY id DESC LIMIT 1`).get();
  expect(last).toEqual({ status: "skipped", last_error: "no e2e jobs in pipeline" });
});
