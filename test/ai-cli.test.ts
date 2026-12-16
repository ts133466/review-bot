import { mkdirSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { CliProvider } from "../src/ai/cli.js";
import { createAiClients, resolveSpecs } from "../src/ai/index.js";
import { loadConfig } from "../src/config.js";

const request = {
  schemaName: "code_review", system: "trusted", prompt: "untrusted", effort: "high" as const,
  schema: z.object({ summary: z.string() }), maxOutputTokens: 1000,
};

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bot-cli-"));
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

async function fixture(reply: object | undefined) {
  const socket = join(tempDir(), "agent.sock");
  const received = vi.fn();
  const closed = vi.fn();
  const server = createServer(async (req, res) => {
    res.once("close", closed);
    let body = "";
    for await (const data of req) body += data;
    received(JSON.parse(body));
    if (reply) res.end(JSON.stringify(reply));
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  return { ai: new CliProvider("codex", "default", socket), received, closed };
}

const success = {
  text: '{"summary":"ok"}', model: "default", effectiveEffort: "high",
  usage: { input: 12, output: 4 },
};

it("requires no OpenAI key and sends only the review, schema and settings to the CLI", async () => {
  const { ai, received } = await fixture(success);
  const beforeRequest = vi.fn();
  expect(await ai.generate({ ...request, beforeRequest })).toEqual({
    data: { summary: "ok" }, model: "default", effectiveEffort: "high", usage: success.usage,
  });
  expect(received).toHaveBeenCalledWith({
    model: "default", effort: "high", system: "trusted", prompt: "untrusted",
    maxOutputTokens: 1000, schema: expect.objectContaining({ additionalProperties: false }),
  });
  expect(beforeRequest).toHaveBeenCalledOnce();
});

it.each([
  ["config", false], ["refused", false], ["truncated", false], ["invalid_output", false],
  ["rate_limit", true], ["unavailable", true],
] as const)("routes %s without exposing provider messages", async (error, retryable) => {
  const { ai } = await fixture({ error, detail: "private" });
  await expect(ai.generate(request)).rejects.toMatchObject({ kind: retryable ? "api" : error, retryable,
    message: expect.not.stringContaining("private") });
});

it("stops on a malformed CLI response", async () => {
  const { ai } = await fixture({ ...success, text: '{"summary":1}' });
  await expect(ai.generate(request)).rejects.toMatchObject({ kind: "invalid_output", retryable: false });
});

it("disconnects the CLI request when the review deadline expires", async () => {
  const { ai, received, closed } = await fixture(undefined);
  const controller = new AbortController();
  const promise = ai.generate({ ...request, signal: controller.signal });
  await vi.waitFor(() => expect(received).toHaveBeenCalledOnce());
  controller.abort();
  await expect(promise).rejects.toThrow();
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
});

it("allows an approved fallback when the CLI container is unavailable", async () => {
  const ai = new CliProvider("codex", "default", join(tempDir(), "missing.sock"));
  await expect(ai.generate(request)).rejects.toMatchObject({ kind: "api", status: 503, retryable: true });
});

it("refuses to send subscription credentials through an API adapter", () => {
  for (const provider of ["codex", "claude-code"] as const) {
    expect(() => resolveSpecs({ AI_PROVIDER: provider, AI_API_KEY: "bad" }, {})).toThrow(/own container/);
    expect(() => resolveSpecs({ AI_PROVIDER: provider, AI_BASE_URL: "https://other.invalid" }, {})).toThrow(/endpoint/);
    expect(() => resolveSpecs({ AI_PROVIDER: provider, AI_MODEL: "--help" }, {})).toThrow(/CLI model/);
    expect(resolveSpecs({ AI_PROVIDER: provider }, { OPENAI_API_KEY: "unrelated", ANTHROPIC_API_KEY: "unused" })
      .review.apiKey).toBeUndefined();
  }
  expect(() => resolveSpecs({ AI_PROVIDER: "cursor" }, {})).toThrow(/CURSOR_API_KEY/);
});

function wizard() {
  const dir = tempDir();
  mkdirSync(join(dir, "scripts"));
  const script = join(dir, "scripts/configure-colima.sh");
  copyFileSync("scripts/configure-colima.sh", script);
  const settings = join(dir, ".env.colima");
  const run = (lines: string[], update = false) => {
    const output = execFileSync("bash", [script, ...(update ? ["configure"] : [])], {
      input: lines.join("\n") + "\n", encoding: "utf8", stdio: "pipe",
    });
    expect(output).not.toContain("private-");
    return parseEnv(readFileSync(settings, "utf8"));
  };
  return { dir, run, settings };
}

it.each([
  ["", "", ["codex"]],
  ["private-claude", "", ["codex", "claude-code"]],
  ["", "private-cursor", ["codex", "cursor"]],
  ["private-claude", "private-cursor", ["codex", "claude-code", "cursor"]],
] as const)("uses only explicitly configured providers (%s, %s)", (claude, cursor, order) => {
  const { dir, run, settings } = wizard();
  const env = run(["https://gitlab.invalid", "7", "private-gitlab", claude, cursor]);
  expect(statSync(settings).mode & 0o777).toBe(0o600);
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  const credentialFile = join(dir, ".env.claude-code");
  expect(existsSync(credentialFile)).toBe(!!claude);
  if (claude) {
    expect(statSync(credentialFile).mode & 0o777).toBe(0o600);
    expect(parseEnv(readFileSync(credentialFile, "utf8"))).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: claude });
  }
  const config = loadConfig(env);
  expect(config.BOT_ALLOWED_PROJECTS).toEqual([7]);
  expect(config.BOT_REVIEW_ONLY).toBe(true);
  for (const routes of Object.values(createAiClients(config, env).reviewRoutes!)) {
    expect(routes.map(r => r.client.provider)).toEqual(order);
    for (const backup of routes.slice(1)) expect(backup.projects).toEqual([7]);
  }
});

it("migrates the previous OpenAI setup while retaining GitLab settings and dropping the old key", () => {
  const { settings, run } = wizard();
  writeFileSync(settings, "GITLAB_URL=https://gitlab.invalid\nGITLAB_TOKEN=private-gitlab\nGITLAB_WEBHOOK_SECRET=secret-0123456789\n" +
    "BOT_ALLOWED_PROJECTS=9\nPOLL_PROJECTS=9\nAI_PROVIDER=openai\nAI_MODEL=gpt-5\nOPENAI_API_KEY=private-old\nREVIEW_SIMPLE_MODEL=gpt-5-mini\n");
  const env = run(["", "private-cursor"], true);
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(env.REVIEW_SIMPLE_MODEL).toBeUndefined();
  expect(loadConfig(env)).toMatchObject({ GITLAB_TOKEN: "private-gitlab", BOT_ALLOWED_PROJECTS: [9], AI_PROVIDER: "codex" });
});
