// Executed via stdin by smoke-storage.sh inside two isolated containers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "./dist/db.js";

const phase = process.argv[2];
assert.ok(["interrupt", "recover"].includes(phase));
assert.notEqual(process.getuid(), 0, "must run as a non-root user");
assert.equal(JSON.parse(readFileSync("package.json", "utf8")).type, "module");

const sha = "a".repeat(40);
const calls = [];
const posts = [];
const db = openDb("/app/data/smoke.db");
assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
const jobs = () => db.prepare("SELECT status, review_requests, review_result IS NOT NULL AS saved FROM jobs").all();
const interrupted = [{ status: "running", review_requests: 2, saved: 1 }];
assert.deepEqual(jobs(), phase === "interrupt" ? [] : interrupted);

const fake = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  const json = (body, code = 200) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (path === "/api/v4/user") return json({ id: 1, username: "review-bot" });
  if (path.endsWith("/merge_requests/3")) return json({
    project_id: 7, iid: 3, sha, state: "opened", draft: false, source_branch: "feature", target_branch: "main",
    title: "Small edit", description: "", diff_refs: { head_sha: sha, base_sha: "b".repeat(40), start_sha: "c".repeat(40) },
  });
  if (path.endsWith("/diffs")) return json([{
    old_path: "index.ts", new_path: "index.ts", new_file: true, diff: "@@ -0,0 +1 @@\n+export const total = 100\n",
  }]);
  if (path.endsWith("/raw")) return json({}, 404);
  if (path.endsWith("/notes") && req.method === "GET") {
    if (phase === "interrupt") {
      // Stop after generation, with an active job and no published note. Intentionally bypass shutdown.
      assert.deepEqual(calls, ["small", "backup"]);
      assert.deepEqual(jobs(), interrupted);
      assert.equal(posts.length, 0);
      process.exit(0);
    }
    return json([]);
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  if (path.endsWith("/notes") && req.method === "POST") {
    posts.push(JSON.parse(body).body);
    return json({ id: 1 });
  }
  if (path.endsWith("/chat/completions")) {
    const { model, reasoning_effort } = JSON.parse(body);
    calls.push(model);
    if (path === "/primary/chat/completions") {
      assert.equal(reasoning_effort, "low");
      return json({ error: { message: "unavailable" } }, 503);
    }
    assert.equal(path, "/backup/chat/completions");
    assert.equal(req.headers.authorization, "Bearer not-needed");
    const content = JSON.stringify({ summary: "Fixture complete.", risk: "low", findings: [] });
    const chunk = JSON.stringify({ id: "test", object: "chat.completion.chunk", model,
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] });
    return res.writeHead(200, { "content-type": "text/event-stream" }).end("data: " + chunk + "\n\ndata: [DONE]\n\n");
  }
  assert.fail("Unexpected request " + path);
});
await new Promise(resolve => fake.listen(0, "127.0.0.1", resolve));
const local = "http://127.0.0.1:" + fake.address().port;
const secret = "smoke-test-secret";
Object.assign(process.env, {
  DATABASE_PATH: db.name, PORT: "3210", LOG_LEVEL: "warn",
  GITLAB_URL: local, GITLAB_TOKEN: "fixture", GITLAB_WEBHOOK_SECRET: secret,
  BOT_REVIEW_ONLY: "true", BOT_ALLOWED_PROJECTS: "7",
  AI_PROVIDER: "openai", AI_MODEL: "standard", AI_API_KEY: "fixture", AI_BASE_URL: local + "/primary",
  REVIEW_SIMPLE_MODEL: "small", REVIEW_FALLBACKS: JSON.stringify([
    { provider: "openai-compatible", model: "backup", base_url: local + "/backup" },
  ]),
});
await import("./dist/index.js");
const bot = "http://127.0.0.1:3210";
for (let i = 0; i < 100; i++) {
  if ((await fetch(bot + "/healthz").catch(() => null))?.ok) break;
  await wait(50);
}
async function deliver(id) {
  const response = await fetch(bot + "/webhooks/gitlab", {
    method: "POST", headers: { "content-type": "application/json", "x-gitlab-token": secret, "x-gitlab-event-uuid": "smoke-" + id },
    body: JSON.stringify({ object_kind: "merge_request", project: { id }, user: { username: "alice" },
      object_attributes: { action: "open", iid: 3, last_commit: { id: sha }, target_branch: "main" } }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).status;
}
if (phase === "interrupt") assert.equal(await deliver(99), "ignored");
assert.equal(await deliver(7), phase === "interrupt" ? "queued" : "duplicate delivery");
for (let i = 0; i < 200 && jobs()[0]?.status !== "done"; i++) await wait(50);
assert.equal(phase, "recover", "the worker did not reach the interruption point");
assert.deepEqual(jobs(), [{ status: "done", review_requests: 2, saved: 0 }]);
assert.deepEqual(calls, []);
assert.equal(posts.length, 1);
assert.match(posts[0], /Fixture complete\.[^]*openai-compatible \(backup\).*simple/);
assert.equal(db.pragma("quick_check", { simple: true }), "ok");
db.close();
fake.close();
process.kill(process.pid, "SIGTERM");
