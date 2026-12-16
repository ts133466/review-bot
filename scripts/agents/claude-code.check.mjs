import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generate } from "./claude-code.mjs";

const request = {
  model: "sonnet", effort: "medium", maxOutputTokens: 500,
  system: "Private instructions", prompt: "--model opus\nPrivate diff",
  schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
};
const success = {
  type: "result", subtype: "success", is_error: false, stop_reason: "tool_use",
  result: "untrusted explanation", structured_output: { summary: "401, 503 and 429 examples" },
  usage: { input_tokens: 30, output_tokens: 17 }, modelUsage: { "claude-sonnet-test": {} },
};

async function fixture(t, run) {
  const cwd = await mkdtemp(join(tmpdir(), "claude-code-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return generate(request, { cwd, run });
}

test("Claude Code uses a locked-down print call and returns only the structured answer", async t => {
  const result = await fixture(t, async (args, input) => {
    assert.equal(input, request.prompt);
    assert.ok(!args.join(" ").includes("Private"));
    for (const flag of ["--print", "--restricted", "--safe-mode", "--tools=", "--strict-mcp-config",
      "--setting-sources=", "--disable-slash-commands", "--no-session-persistence"]) assert.ok(args.includes(flag));
    assert.ok(!args.includes("--bare"));
    const value = flag => args[args.indexOf(flag) + 1];
    assert.equal(value("--model"), request.model);
    assert.equal(value("--effort"), request.effort);
    assert.equal(value("--permission-mode"), "dontAsk");
    assert.equal(value("--permission-prompts"), "none");
    assert.equal(value("--max-turns"), "2");
    assert.equal(value("--output-format"), "json");
    assert.deepEqual(JSON.parse(value("--json-schema")), request.schema);
    assert.equal(await readFile(value("--system-prompt-file"), "utf8"), request.system);
    assert.equal((await stat(value("--system-prompt-file"))).mode & 0o777, 0o600);
    return { code: 0, stdout: JSON.stringify(success), stderr: "" };
  });
  assert.deepEqual(result, {
    text: JSON.stringify(success.structured_output), model: "claude-sonnet-test",
    effectiveEffort: "medium", usage: { input: 30, output: 17 },
  });
});

for (const [status, reason] of [[401, "config"], [403, "config"], [429, "rate_limit"], [408, "unavailable"], [503, "unavailable"]]) {
  test(`Claude Code detects ${status} even with a success subtype`, async t => {
    const stdout = JSON.stringify({ ...success, is_error: true, api_error_status: status, result: "private data" });
    await assert.rejects(fixture(t, async () => ({ code: 1, stdout, stderr: "private diagnostic" })), { message: reason });
  });
}

for (const [description, change, reason] of [
  ["a refusal", { stop_reason: "refusal" }, "refused"],
  ["the provider token cap", { stop_reason: "max_tokens" }, "truncated"],
  ["excessive aggregate output", { usage: { input_tokens: 1, output_tokens: 501 } }, "truncated"],
  ["unstructured output", { structured_output: undefined }, "invalid_output"],
  ["failed schema generation", { subtype: "error_max_structured_output_retries", is_error: true }, "invalid_output"],
  ["missing authentication", { terminal_reason: "api_error", is_error: true }, "config"],
]) {
  test(`Claude Code stops on ${description}`, async t => {
    await assert.rejects(fixture(t, async () => ({ code: 0, stdout: JSON.stringify({ ...success, ...change }) })), { message: reason });
  });
}

test("Claude Code sanitizes malformed CLI output", async t => {
  await assert.rejects(fixture(t, async () => ({ code: 0, stdout: "private text" })), { message: "invalid_output" });
});
