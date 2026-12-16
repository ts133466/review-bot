import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generate } from "./codex.mjs";

const request = {
  model: "default", effort: "low", system: "Private system", prompt: "Private MR",
  schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"], additionalProperties: false },
  maxOutputTokens: 512,
};
const text = JSON.stringify({ summary: "No concerns." });
const message = { type: "item.completed", item: { type: "agent_message", text, phase: "final_answer" } };
const completed = { type: "turn.completed", usage: { input_tokens: 42, cached_input_tokens: 12, output_tokens: 13 } };
const lines = (...events) => events.map(event => JSON.stringify(event)).join("\n") + "\n";
const success = { code: 0, stdout: lines(message, completed), stderr: "" };

async function fixture(t, run, overrides) {
  const cwd = await mkdtemp(join(tmpdir(), "codex-review-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return generate({ ...request, ...overrides }, { cwd, run });
}

test("uses the isolated ChatGPT login, sends MR text only via stdin and validates the output schema", async t => {
  const result = await fixture(t, async (args, stdin) => {
    assert.equal(args[0], "exec");
    assert.equal(args.at(-1), "-");
    assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
    for (const flag of [
      "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--strict-config",
      'forced_login_method="chatgpt"', 'approval_policy="never"', 'model_reasoning_effort="low"',
      'history.persistence="none"', 'web_search="disabled"', "features.shell_tool=false",
      "features.unified_exec=false", "features.multi_agent=false", "features.apps=false", "features.js_repl=false",
    ]) assert.ok(args.includes(flag), flag);
    assert.ok(!args.includes("--model"));
    assert.doesNotMatch(args.join(" "), /Private/);
    assert.match(stdin, /Private system[\s\S]*512 output tokens[\s\S]*Private MR/);
    const schema = args[args.indexOf("--output-schema") + 1];
    assert.equal((await stat(schema)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(schema, "utf8")), request.schema);
    return { ...success, stdout: lines(
      { type: "thread.started" }, { type: "turn.started" },
      { type: "item.completed", item: { type: "agent_message", phase: "commentary", text: "Checking" } },
      { type: "item.completed", item: { type: "reasoning", text: "private" } }, message, completed,
    ) };
  });
  assert.deepEqual(result, { model: "default", text, effectiveEffort: "low", usage: { input: 42, output: 13 } });
});

test("sends a selected model and maps max to xhigh", async t => {
  const result = await fixture(t, async args => {
    assert.equal(args[args.indexOf("--model") + 1], "custom");
    assert.ok(args.includes('model_reasoning_effort="xhigh"'));
    return success;
  }, { model: "custom", effort: "max" });
  assert.equal(result.model, "custom");
  assert.equal(result.effectiveEffort, "xhigh");
});

test("classifies terminal errors without leaking provider diagnostics", async t => {
  for (const [message, expected] of [
    ["HTTP 401 authentication required", "config"],
    ["Unknown model", "config"],
    ["model refused the request", "refused"],
    ["Hit your usage limit", "rate_limit"],
    ["HTTP 429", "rate_limit"],
    ["unexpected status 503", "unavailable"],
    ["stream disconnected before completion", "unavailable"],
    ["max_output_tokens exceeded", "truncated"],
  ]) {
    const stdout = lines({ type: "turn.failed", error: { message: message + " sensitive info" } });
    await assert.rejects(fixture(t, async () => ({ code: 1, stdout, stderr: "private" })), { message: expected });
  }
  await assert.rejects(fixture(t, async () => ({
    code: 1, stdout: "", stderr: "Not logged in. Run codex login.",
  })), { message: "config" });
});

test("rejects incomplete streams, tool calls and over-budget output", async t => {
  for (const stdout of [
    "garbled 429", lines(message), lines(completed),
    lines({ type: "item.started", item: message.item }, completed),
    lines({ type: "item.completed", item: { ...message.item, phase: "commentary" } }, completed),
  ]) {
    await assert.rejects(fixture(t, async () => ({ ...success, stdout })), { message: "invalid_output" });
  }
  const stdout = lines({ type: "item.started", item: { type: "command_execution" } }, message, completed);
  await assert.rejects(fixture(t, async () => ({ ...success, stdout })), { message: "config" });
  await assert.rejects(fixture(t, async () => success, { maxOutputTokens: 12 }), { message: "truncated" });
});
