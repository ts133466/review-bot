/**
 * The post-merge bot end to end, with fake GitLab and Claude servers:
 * merge -> entry + cleanup -> main pipeline fails, then passes -> manual entry edits -> tag -> release notes.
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

// ---- fake GitLab state ----
const mr = (iid: number, title: string, branch: string, labels: string[] = []) => ({
  id: 100 + iid, iid, project_id: 7, title, description: "", state: "merged", draft: false, sha: `head${iid}`,
  merge_commit_sha: `merge${iid}`, squash_commit_sha: null, merged_at: "2026-12-12T10:00:00Z", labels,
  source_branch: branch, target_branch: "main", web_url: `http://gl/team/app/-/merge_requests/${iid}`, updated_at: "2026-12-12T10:00:00Z",
  author: { username: iid === 4 ? "bob" : "alice" }, diff_refs: { base_sha: "b", head_sha: `head${iid}`, start_sha: "s" },
});
const mrs: Record<number, ReturnType<typeof mr>> = {
  2: { ...mr(2, "Older change", "old"), merged_at: "2026-12-01T10:00:00Z" },
  3: mr(3, "Discount codes at checkout", "Feature/Discount_Codes", ["feature"]),
  4: mr(4, "fix: Handle empty cart", "fix-cart"),
  5: mr(5, "Refactor pricing module", "refactor-pricing"),
  6: mr(6, "Bump test dependencies", "deps"),
};
const notes: Record<number, { id: number; body: string; author: string }[]> = {};
let noteSeq = 0;
const stoppedEnvs: number[] = [];
const releases: Record<string, { tag_name: string; name: string; description: string }> = {
  "v1.2.0": { tag_name: "v1.2.0", name: "v1.2.0", description: "Hand-written notes. Do not touch." },
};
const pipelines: Record<number, { sha: string; status: string; finished_at: string; jobs: object[] }> = {};
const tags = [
  { name: "v1.2.0", target: "t3", commit: { id: "c120", committed_date: "2026-12-14T00:00:00Z" } },
  { name: "v1.1.0", target: "t2", commit: { id: "c110", committed_date: "2026-12-13T00:00:00Z" } },
  { name: "v1.0.0", target: "t1", commit: { id: "c100", committed_date: "2026-12-05T00:00:00Z" } },
];

const CONFIG_YML = `post_merge:
  stop_environments: ["review/{slug}"]
  instructions: Written for shop owners.
release_notes:
  enabled: true
`;

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s ? JSON.parse(s) : undefined));
  });
}
const json = (res: ServerResponse, data: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));

const fakeGitLab = createServer(async (req, res) => {
  const url = new URL(req.url!, "http://x");
  const p = url.pathname.replace("/api/v4", "");
  const q = url.searchParams;
  let m: RegExpMatchArray | null;
  if (p === "/user") return json(res, { id: 1, username: "bot" });
  if (p === "/projects/7") return json(res, { id: 7, path_with_namespace: "team/app", default_branch: "main", web_url: "http://gl/team/app" });
  if (p === "/projects/7/repository/files/.gitlab-bot.yml/raw") return res.writeHead(200, { "content-type": "text/plain" }).end(CONFIG_YML);
  if (p === "/projects/7/merge_requests" && q.get("state") === "merged") return json(res, Object.values(mrs));
  if ((m = p.match(/^\/projects\/7\/merge_requests\/(\d+)$/))) return json(res, mrs[Number(m[1])]);
  if ((m = p.match(/^\/projects\/7\/merge_requests\/(\d+)\/diffs$/)))
    return json(res, [{ old_path: "src/x.ts", new_path: "src/x.ts", new_file: false, renamed_file: false, deleted_file: false, diff: `@@ -1 +1 @@\n-a\n+${mrs[Number(m[1])]!.title}\n` }]);
  if ((m = p.match(/^\/projects\/7\/merge_requests\/(\d+)\/notes$/))) {
    const list = (notes[Number(m[1])] ??= []);
    if (req.method === "GET") return json(res, [...list].reverse().map((n) => ({ id: n.id, body: n.body, system: false, created_at: "", author: { username: n.author } })));
    list.push({ id: ++noteSeq, body: (await readBody(req)).body, author: "bot" });
    return json(res, { id: noteSeq });
  }
  if ((m = p.match(/^\/projects\/7\/merge_requests\/(\d+)\/notes\/(\d+)$/))) {
    notes[Number(m[1])]!.find((n) => n.id === Number(m![2]))!.body = (await readBody(req)).body;
    return json(res, {});
  }
  if (p === "/projects/7/environments")
    return json(res, q.get("name") === "review/feature-discount-codes" ? [{ id: 9, name: q.get("name"), state: "available" }] : []);
  if (p === "/projects/7/environments/9/stop") { stoppedEnvs.push(9); return json(res, {}); }
  if (p === "/projects/7/pipelines") {
    const found = Object.entries(pipelines).filter(([, pl]) => pl.sha === q.get("sha") && q.get("ref") === "main");
    return json(res, found.map(([id, pl]) => ({ id: Number(id), project_id: 7, sha: pl.sha, ref: "main", status: pl.status, web_url: `http://gl/p/${id}`, updated_at: pl.finished_at })));
  }
  if ((m = p.match(/^\/projects\/7\/pipelines\/(\d+)$/))) {
    const pl = pipelines[Number(m[1])]!;
    return json(res, { id: Number(m[1]), project_id: 7, sha: pl.sha, ref: "main", status: pl.status, web_url: `http://gl/p/${m[1]}`, updated_at: pl.finished_at, finished_at: pl.finished_at });
  }
  if ((m = p.match(/^\/projects\/7\/pipelines\/(\d+)\/jobs$/)))
    return json(res, pipelines[Number(m[1])]!.jobs.map((j: any) => ({ ...j, stage: "deploy", web_url: `http://gl/j/${j.id}`, duration: 1 })));
  if (p === "/projects/7/deployments")
    return json(res, [
      { id: 1, sha: "merge3", ref: "main", status: "success", environment: { id: 2, name: "staging", external_url: "https://staging.example" }, deployable: { id: 702, name: "deploy-staging", pipeline: { id: 70 } } },
      { id: 0, sha: "old", ref: "main", status: "success", environment: { id: 3, name: "production", external_url: null }, deployable: { id: 1, name: "x", pipeline: { id: 1 } } },
    ]);
  if (p === "/projects/7/repository/tags") return json(res, tags);
  if (p === "/projects/7/repository/compare")
    return json(res, { commits: q.get("from") === "v1.0.0" && q.get("to") === "v1.1.0" ? ["merge3", "merge4", "merge5", "merge6", "other"].map((id) => ({ id })) : [] });
  if ((m = p.match(/^\/projects\/7\/releases\/(.+)$/))) {
    const tag = decodeURIComponent(m[1]!);
    if (req.method === "GET") return releases[tag] ? json(res, releases[tag]) : json(res, { message: "404" }, 404);
    releases[tag]!.description = (await readBody(req)).description;
    return json(res, releases[tag]);
  }
  if (p === "/projects/7/releases" && req.method === "POST") {
    const b = await readBody(req);
    releases[b.tag_name] = b;
    return json(res, b, 201);
  }
  json(res, { message: `no route ${req.method} ${p}` }, 404);
});

const claudeRequests: any[] = [];
const fakeClaude = createServer(async (req, res) => {
  const body = await readBody(req);
  claudeRequests.push(body);
  const prompt = body.messages[0].content as string;
  const entry = prompt.includes("Discount codes")
    ? { user_facing: true, category: "feature", entry: "Shop owners can offer discount codes at checkout.", breaking_change: "The old /coupons endpoint was removed." }
    : prompt.includes("Refactor")
      ? { user_facing: false, category: "internal", entry: "Pricing code moved into its own module.", breaking_change: null }
      : { user_facing: true, category: "improvement", entry: "Something improved.", breaking_change: null };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", { message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 500, output_tokens: 0 } } });
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: JSON.stringify(entry) } });
  ev("content_block_stop", { index: 0 });
  ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 80 } });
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

it("handles merge, main pipeline, changelog edits and release notes", async () => {
  const config = loadConfig({ GITLAB_URL: gitlabUrl, GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: SECRET, LOG_LEVEL: "silent" });
  const db = openDb(":memory:");
  const queue = new Queue(db);
  const gitlab = new GitLabClient(config.GITLAB_URL, config.GITLAB_TOKEN);
  const app = buildServer({ db, queue, webhookSecret: SECRET, botUsername: "bot", reviewDrafts: false, logLevel: "silent" });
  const ai = aiFor({ provider: "anthropic", model: "claude-opus-5-5", apiKey: "test", baseURL: claudeUrl });
  const worker = new Worker(queue, { config, db, gitlab, ai, botUsername: "bot", log: app.log }, 50);

  let n = 0;
  const send = (payload: object) =>
    app.inject({ method: "POST", url: "/webhooks/gitlab", headers: { "x-gitlab-token": SECRET, "x-gitlab-event-uuid": `u${n++}` }, payload });
  const drain = async () => {
    worker.start(1);
    for (let i = 0; i < 80; i++) {
      await sleep(50);
      const busy = db.prepare(`SELECT COUNT(*) AS c FROM jobs WHERE status IN ('queued', 'running')`).get() as { c: number };
      if (busy.c === 0) break;
    }
    await worker.stop();
  };
  const merge = (iid: number) => send({ object_kind: "merge_request", user: { username: "alice" }, project: { id: 7 }, object_attributes: { iid, action: "merge" } });
  const comment = (iid: number, text: string, id: number) =>
    send({ object_kind: "note", user: { username: "alice" }, project: { id: 7 }, object_attributes: { id, note: text, noteable_type: "MergeRequest" }, merge_request: { iid } });
  const pipelineDone = (id: number) =>
    send({ object_kind: "pipeline", project: { id: 7, default_branch: "main" }, object_attributes: { id, ref: "main", sha: pipelines[id]!.sha, status: pipelines[id]!.status, finished_at: pipelines[id]!.finished_at } });
  const postMergeNote = (iid: number) => notes[iid]?.find((x) => x.body.includes("gitlab-bots:post-merge"))?.body ?? "";

  // 1. MR 3 merged: Claude writes the entry, the review environment is stopped, the pipeline isn't done yet.
  await merge(3);
  await drain();
  expect(claudeRequests[0].fallbacks).toBe("default");
  expect(claudeRequests[0].output_config.effort).toBe("low");
  expect(claudeRequests[0].messages[0].content).toContain("<audience>\nWritten for shop owners.\n</audience>");
  expect(stoppedEnvs).toEqual([9]);
  let note = postMergeNote(3);
  expect(note).toContain("**Release note** · ✨ Features\n> Shop owners can offer discount codes at checkout.");
  expect(note).toContain("⚠️ **Breaking change:** The old /coupons endpoint was removed.");
  expect(note).toContain("⏳ waiting");
  expect(note).toContain("🧹 Stopped environment `review/feature-discount-codes`");

  // 2. The main pipeline for the merge commit fails: note updated, author told in a separate comment.
  pipelines[70] = { sha: "merge3", status: "failed", finished_at: "2026-12-12T10:10:00Z", jobs: [{ id: 701, name: "smoke", status: "failed", allow_failure: false }, { id: 702, name: "deploy-staging", status: "success", allow_failure: false }] };
  await pipelineDone(70);
  await drain();
  note = postMergeNote(3);
  expect(note).toContain("**Pipeline on `main`:** ❌ failed · [#70](http://gl/p/70) · failed: [smoke](http://gl/j/701)");
  expect(note).toContain("🌐 Deployed to [staging](https://staging.example)");
  expect(note).not.toContain("production");
  expect(notes[3]!.filter((x) => x.body.startsWith("@alice ❌ The pipeline on `main` failed"))).toHaveLength(1);

  // 3. Someone retries the job and it passes: same note now green, no second alarm.
  Object.assign(pipelines[70]!, { status: "success", finished_at: "2026-12-12T10:30:00Z", jobs: [{ id: 701, name: "smoke", status: "success", allow_failure: false }] });
  await pipelineDone(70);
  await drain();
  expect(postMergeNote(3)).toContain("✅ passed · [#70](http://gl/p/70)");
  expect(notes[3]!.filter((x) => x.body.includes("failed after this merge"))).toHaveLength(1);

  // 4. Manual entry edits: MR 3 gets a new text and section, MR 6 is left out.
  //    (MR 4 was merged before the bot was installed: it never gets a merge event.)
  await comment(3, "@bot changelog fix: Discount codes no longer apply twice.", 501);
  for (const iid of [5, 6]) await merge(iid);
  await drain();
  await comment(6, "/bot changelog skip", 502);
  await drain();
  expect(postMergeNote(3)).toContain("**Release note** · 🐛 Fixes\n> Discount codes no longer apply twice.");
  expect(postMergeNote(5)).toContain("🔧 Internal (not shown to users)");
  expect(postMergeNote(6)).toContain("left out of release notes");

  // 5. Tag v1.1.0 pushed: release created from the MRs between v1.0.0 and v1.1.0.
  await send({ object_kind: "tag_push", ref: "refs/tags/v1.1.0", after: "t2", checkout_sha: "c110", project: { id: 7 } });
  await drain();
  const rel = releases["v1.1.0"]!.description;
  expect(rel).toContain("## v1.1.0");
  expect(rel).toContain("### ⚠️ Breaking changes\n- The old /coupons endpoint was removed. ([!3]");
  expect(rel).toContain("### 🐛 Fixes\n- Discount codes no longer apply twice. ([!3](http://gl/team/app/-/merge_requests/3))\n- Handle empty cart ([!4]");
  expect(rel).toContain("<details><summary>🔧 Internal (1)</summary>\n\n- Pricing code moved into its own module. ([!5]");
  expect(rel).not.toContain("!6");
  expect(rel).not.toContain("!2]");
  expect(rel).toContain("3 merged MRs since v1.0.0");
  expect(postMergeNote(3)).toContain("📦 **Released in** [v1.1.0](http://gl/team/app/-/releases/v1.1.0)");

  // 6. A release whose notes a person wrote is left alone.
  await send({ object_kind: "tag_push", ref: "refs/tags/v1.2.0", after: "t3", checkout_sha: "c120", project: { id: 7 } });
  await drain();
  expect(releases["v1.2.0"]!.description).toBe("Hand-written notes. Do not touch.");
  const last = db.prepare(`SELECT status, last_error FROM jobs WHERE kind = 'release_notes' ORDER BY id DESC LIMIT 1`).get();
  expect(last).toEqual({ status: "skipped", last_error: "release notes were written by a person; left as they are" });

  // Nothing failed along the way.
  expect(db.prepare(`SELECT COUNT(*) AS c FROM jobs WHERE status = 'failed'`).get()).toEqual({ c: 0 });
});
