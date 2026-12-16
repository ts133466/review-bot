import Fastify from "fastify";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { AiError, createAiClients } from "../src/ai/index.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { GitLabError, type GitLabClient } from "../src/gitlab/client.js";
import { Queue } from "../src/queue.js";
import { Worker } from "../src/worker.js";
import { writeChatCompletion } from "./helpers.js";

const log = Fastify().log;
type Response = number | "refused" | "bad JSON" | "stall";
let outcomes: Response[];
const sent: { route: string; key?: string; model: string; effort?: string; max: number; prompt: string }[] = [];
const server = createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  const body = JSON.parse(text);
  sent.push({ route: req.url!.split("/")[1]!, key: req.headers.authorization, model: body.model,
    effort: body.reasoning_effort, max: body.max_tokens ?? body.max_completion_tokens, prompt: body.messages[1].content });
  const action = outcomes.shift() ?? 200;
  if (action === "stall") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": waiting\n\n");
    return;
  }
  if (typeof action === "number" && action !== 200) {
    res.writeHead(action, { "content-type": "application/json", ...(action === 429 ? { "retry-after": "150" } : {}) });
    res.end(JSON.stringify({ error: { message: "private detail" } }));
    return;
  }
  const content = action === "bad JSON" ? "bad" : JSON.stringify({ summary: "Tested.", risk: "low", findings: [] });
  writeChatCompletion(res, body, { id: "id", object: "chat.completion", created: 0, model: body.model + "-served",
    choices: [{ index: 0, finish_reason: "stop", message: { content, refusal: action === "refused" ? "private detail" : null } }],
    usage: { prompt_tokens: 11, completion_tokens: 4 } });
});

let url: string;
beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); server.closeAllConnections(); });
beforeEach(() => { outcomes = []; sent.length = 0; });

function settings(extra: NodeJS.ProcessEnv = {}) {
  return loadConfig({
    GITLAB_URL: "https://gitlab.invalid", GITLAB_TOKEN: "test", GITLAB_WEBHOOK_SECRET: "fixture-0123456789",
    AI_PROVIDER: "openai", AI_API_KEY: "primary-key", AI_MODEL: "default", AI_BASE_URL: url + "/primary",
    REVIEW_SIMPLE_MODEL: "economy", REVIEW_STANDARD_MODEL: "normal", REVIEW_DEEP_MODEL: "power",
    REVIEW_FALLBACKS: JSON.stringify([{ provider: "xai", model: "backup", base_url: url + "/backup",
      api_key_env: "BACKUP_KEY", reasoning_effort: true, deep_model: "backup-power", max_output_tokens: 500,
      max_diff_chars: 100, projects: [7] }]),
    ...extra,
  });
}

function fixture(extra: NodeJS.ProcessEnv = {}, yaml: string | null = null, project = 7) {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const queue = new Queue(db);
  const config = settings(extra);
  const ai = createAiClients(config, { BACKUP_KEY: "other-key", CURSOR_API_KEY: "fixture-cursor" });
  const files = [{ new_path: "src/auth.ts", old_path: "src/auth.ts", diff: "@@ -0,0 +1 @@\n+line\n" }];
  const post = vi.fn(async (_project: number, _iid: number, _body: string) => {});
  const gitlab = {
    getMergeRequest: async (_id: number, iid: number) => ({
      project_id: project, iid, title: "Fixture", description: "", state: "opened", sha: "head",
      source_branch: "feature", target_branch: "main", diff_refs: { head_sha: "head", start_sha: "start", base_sha: "base" },
    }),
    getRawFile: async () => yaml, listMergeRequestDiffs: async () => files,
    listNotes: async () => [], createNote: post,
  } as unknown as GitLabClient;
  const run = async (iid = 1, retry = false) => {
    if (retry) db.prepare("UPDATE jobs SET run_after = datetime('now') WHERE mr_iid = ?").run(iid);
    else queue.enqueue({ kind: "review", projectId: project, mrIid: iid, headSha: "head" });
    const w = new Worker(queue, { config, db, gitlab, ai, botUsername: "bot", log });
    w.start(1);
    await w.stop();
    return db.prepare(`SELECT status, review_requests, review_ms, unixepoch(run_after) - unixepoch(updated_at) AS delay
      FROM jobs WHERE mr_iid = ?`).get(iid) as { status: string; review_requests: number; review_ms: number; delay: number };
  };
  return { run, post, files, db, ai };
}

it("uses Cursor after Codex and Claude Code availability failures in the Colima setup", async () => {
  const { run, post, ai } = fixture({
    AI_PROVIDER: "codex", AI_API_KEY: "", AI_BASE_URL: "", REVIEW_DEEP_MODEL: "",
    REVIEW_FALLBACKS: JSON.stringify([
      { provider: "claude-code", model: "sonnet", projects: [7] },
      { provider: "cursor", model: "composer-2", projects: [7] },
    ]),
  });
  const tried: string[] = [];
  for (const { client } of ai.reviewRoutes!.deep) {
    vi.spyOn(client, "generate").mockImplementation(async req => {
      tried.push(client.provider);
      req.beforeRequest?.();
      if (client.provider === "codex") throw new AiError("rate limited", "api", true, 429);
      if (client.provider === "claude-code") throw new AiError("unavailable", "api", true, 503);
      return { data: { summary: "Reviewed.", findings: [], risk: "low" }, model: client.model,
        usage: { input: 2, output: 1 }, effectiveEffort: null };
    });
  }
  expect(await run()).toMatchObject({ status: "done", review_requests: 3 });
  expect(tried).toEqual(["codex", "claude-code", "cursor"]);
  expect(post.mock.calls[0]?.[2]).toMatch(/composer-2 · cursor \(backup\).*effort provider default/);
});

it("selects the model and effort on the wire for every MR without restarting", async () => {
  const { run, files } = fixture();
  await run();
  files[0] = { new_path: "docs/guide.md", old_path: "docs/guide.md", diff: "@@ -0,0 +1 @@\n+docs\n" };
  await run(2);
  files[0] = { new_path: "app.ts", old_path: "app.ts", diff: "@@ -0,0 +1,41 @@\n" + "+line\n".repeat(41) };
  await run(3);
  expect(sent.map(r => [r.model, r.effort])).toEqual([["power", "high"], ["economy", "low"], ["normal", "medium"]]);
});

it("walks the approved list in order without sharing credentials", async () => {
  outcomes = [503, 429, 200];
  const { run, post } = fixture({ REVIEW_FALLBACKS: JSON.stringify([
    { provider: "xai", model: "second", base_url: url + "/second", api_key_env: "BACKUP_KEY" },
    { provider: "ollama", model: "third", base_url: url + "/third" },
  ]) });
  expect(await run()).toMatchObject({ status: "done", review_requests: 3 });
  expect(sent.map(r => [r.route, r.key])).toEqual([
    ["primary", "Bearer primary-key"], ["second", "Bearer other-key"], ["third", "Bearer not-needed"],
  ]);
  expect(post.mock.calls[0]?.[2]).toContain("third-served · ollama (backup)");
});

it("supports the legacy fixed model and effort", async () => {
  await fixture({ REVIEW_ADAPTIVE: "false", REVIEW_EFFORT: "xhigh" }).run();
  expect(sent[0]).toMatchObject({ model: "default", effort: "xhigh" });
});

it.each([408, 429, 503, "stall"] as const)("switches on %s, respects backup limits and reports the actual result", async failure => {
  outcomes = [failure, 200];
  const { run, post, files } = fixture({ REVIEW_ATTEMPT_TIMEOUT_MS: "600" });
  files.unshift({ new_path: "README.md", old_path: "README.md", diff: "@@ -0,0 +1 @@\n+" + "x".repeat(75) });
  expect(await run()).toMatchObject({ status: "done", review_requests: 2 });
  expect(sent).toHaveLength(2);
  expect(sent[0]).toMatchObject({ model: "power", key: "Bearer primary-key", max: 8192 });
  expect(sent[1]).toMatchObject({ model: "backup-power", key: "Bearer other-key", effort: "high", max: 500 });
  expect(sent[0]?.prompt).toContain("README.md");
  expect(sent[1]?.prompt).not.toContain("README.md");
  expect(sent[1]?.prompt).toContain("src/auth.ts");
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0]?.[2]).toMatch(/Partial review.*1\/2[^]*backup-power-served.*xai \(backup\).*deep.*high/);
});

it.each([401, 403, 400, "refused", "bad JSON"] as const)("stops instead of switching on %s", async failure => {
  outcomes = [failure, failure];
  const { run, post } = fixture();
  expect((await run()).status).toBe("failed");
  expect(sent.map(r => r.route)).toEqual(failure === "bad JSON" ? ["primary", "primary"] : ["primary"]);
  expect(post.mock.calls[0]?.[2]).not.toContain("private detail");
});

it("enforces both operator project scope and repository provider restrictions", async () => {
  outcomes = [503, 503];
  expect((await fixture({}, null, 8).run()).status).toBe("queued");
  expect((await fixture({}, "review: {allowed_providers: [openai]}").run()).status).toBe("queued");
  expect((await fixture({}, "review: {allowed_providers: [ollama]}").run()).status).toBe("failed");
  expect(sent.map(r => r.route)).toEqual(["primary", "primary"]);
  expect((await fixture({}, "review: {allowed_providers: [xai]}").run()).status).toBe("done");
  expect(sent.at(-1)?.route).toBe("backup");
});

it("shares cooldowns across workers and keeps a checkpoint for a failed backup publication", async () => {
  const { run, post } = fixture();
  outcomes = [429, 200, 200];
  post.mockRejectedValueOnce(new GitLabError("busy", 503));
  expect((await run()).status).toBe("queued");
  expect((await run(1, true)).status).toBe("done");
  expect((await run(2)).status).toBe("done");
  expect(sent.map(r => r.route)).toEqual(["primary", "backup", "backup"]);
  expect(post.mock.calls[1]?.[2]).toContain("backup-power-served");
});

it("persists the request cap across worker retries, including JSON repairs", async () => {
  const { run } = fixture({ REVIEW_MAX_REQUESTS: "3", REVIEW_COOLDOWN_MS: "0" });
  outcomes = [503, 503, "bad JSON", 200];
  expect(await run()).toMatchObject({ status: "queued", review_requests: 2 });
  expect(await run(1, true)).toMatchObject({ status: "failed", review_requests: 3 });
  expect(sent).toHaveLength(3);
});

it("respects Retry-After and sends no requests while all alternatives cool down", async () => {
  const { run } = fixture();
  outcomes = [429, 429];
  const result = await run();
  expect(result.status).toBe("queued");
  expect(result.delay).toBeGreaterThanOrEqual(149);
  expect(await run(2)).toMatchObject({ status: "queued", review_requests: 0 });
  expect(sent).toHaveLength(2);
});

it("stops a stalled stream at the overall time budget even if another provider is available", async () => {
  const { run } = fixture({ REVIEW_TOTAL_TIMEOUT_MS: "400" });
  outcomes = ["stall", 200];
  expect((await run()).status).toBe("failed");
  expect(sent.map(r => r.route)).toEqual(["primary"]);
});

it("validates fallback settings without exposing credentials or reusing primary secrets", () => {
  for (const bad of ["invalid JSON", "{}", '[{"provider":"xai","model":"a","api_key":"private-value"}]']) {
    expect(() => settings({ REVIEW_FALLBACKS: bad })).toThrow(/REVIEW_FALLBACKS/);
    expect(() => settings({ REVIEW_FALLBACKS: bad })).not.toThrow(/private-value/);
  }
  expect(() => createAiClients(settings(), {})).toThrow("BACKUP_KEY");
  const unnamed = settings({ REVIEW_FALLBACKS: '[{"provider":"xai","model":"backup"}]' });
  expect(() => createAiClients(unnamed, {})).toThrow("XAI_API_KEY");
});

it("invalidates backup results when a file outside the primary selection becomes unavailable", async () => {
  const { files, post, run } = fixture({ REVIEW_MAX_DIFF_CHARS: "150" });
  const change = (path: string, size: number) => ({
    new_path: path, old_path: path, diff: "@@ -0,0 +1 @@\n+" + "x".repeat(size) + "\n",
  });
  files.splice(0, files.length, change("a.ts", 110), change("b.ts", 55), change("c.ts", 55));
  outcomes = [503, 200, 200];
  post.mockRejectedValueOnce(new GitLabError("busy", 503));
  expect((await run()).status).toBe("queued");
  expect(sent[1]?.prompt).toContain("b.ts");
  Object.assign(files[1]!, { collapsed: true });
  expect((await run(1, true)).status).toBe("done");
  expect(sent[2]?.prompt).toContain("c.ts");
  expect(sent[2]?.prompt).not.toContain("b.ts");
});
