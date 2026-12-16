import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, statSync } from "node:fs";
import * as sdk from "@cursor/sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { CursorProvider, runCursorSdk } from "../src/ai/cursor.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn(),
}));

const client = new CursorProvider({ model: "composer-2", apiKey: "cursor-secret" });
const question = {
  schema: z.object({ ok: z.boolean() }), schemaName: "code_review",
  prompt: "private diff", system: "Only review changes.", effort: "high" as const, maxOutputTokens: 1024,
};

// Mock only the IPC boundary and Agent.create. Exercise the actual SDK store,
// virtual filesystem, SDK error types and both sides of the adapter.
type CursorInput = Parameters<typeof runCursorSdk>[0];
let options: ForkOptions;
let cwd: string;
let child: EventEmitter & { kill: ReturnType<typeof vi.fn> };
let signal: AbortController;
beforeEach(() => {
  cwd = "";
  signal = new AbortController();
  child = Object.assign(new EventEmitter(), { kill: vi.fn((name: string) => {
    if (name === "SIGTERM") signal.abort();
    else if (name === "SIGKILL") child.emit("close");
  }) });
  vi.mocked(fork).mockImplementation(((_file: URL, _args: string[], opts: ForkOptions) => {
    options = opts;
    cwd = opts.cwd as string;
    expect(statSync(cwd).mode & 0o077).toBe(0);
    return Object.assign(child, {
      send: async (input: CursorInput) => {
        const reply = await runCursorSdk(input, cwd, signal.signal);
        child.emit("message", reply);
        child.emit("close");
      },
    }) as unknown as ChildProcess;
  }) as typeof fork);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(fork).mockReset();
  if (cwd) expect(existsSync(cwd)).toBe(false);
});

function fixture() {
  const cancel = vi.fn(async () => {});
  const wait = vi.fn(async (): Promise<Partial<sdk.RunResult>> => ({
    status: "finished", result: '```json\n{"ok":true}\n```', model: { id: "composer-served" },
    usage: { inputTokens: 17, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 26 },
  }));
  const send = vi.fn(async () => ({ wait, cancel }));
  const close = vi.fn();
  const create = vi.spyOn(sdk.Agent, "create").mockResolvedValue({ send, close } as unknown as Awaited<ReturnType<typeof sdk.Agent.create>>);
  return { create, close, send, wait, cancel };
}

it("keeps Cursor text-only, isolates credentials and validates the served reply", async () => {
  vi.stubEnv("GITLAB_TOKEN", "private-token");
  vi.stubEnv("OPENAI_API_KEY", "other-key");
  vi.stubEnv("CURSOR_API_KEY", "other-cursor-key");
  const beforeRequest = vi.fn();
  const { create, send, close } = fixture();
  expect(await client.generate({ ...question, beforeRequest })).toEqual({
    data: { ok: true }, model: "composer-served", usage: { input: 17, output: 9 }, effectiveEffort: null,
  });
  expect(JSON.stringify(client)).not.toContain("cursor-secret");
  expect(JSON.stringify(vi.mocked(fork).mock.calls)).not.toMatch(/private-token|cursor-key|other-key|cursor-secret|private diff/);
  expect(options).toMatchObject({ env: { HOME: cwd, TMPDIR: cwd }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  expect(beforeRequest).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledExactlyOnceWith({
    apiKey: "cursor-secret", model: { id: "composer-2" }, tools: [],
    local: { cwd, fs: expect.anything(), store: expect.any(sdk.JsonlLocalAgentStore),
      settingSources: [], enableAgentRetries: false, onToolApproval: expect.any(Function) },
  });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/Only review changes\.[\s\S]*JSON Schema[\s\S]*"ok"[\s\S]*private diff/),
    { limits: { maxSteps: 1, maxOutputTokens: 1024 } },
  );
  expect(close).toHaveBeenCalledTimes(1);
});

it.each([
  [new sdk.NetworkError("private diff", { status: 503 }), "api", true, 503],
  [new sdk.RateLimitError("cursor-secret", { retryAfterMs: 15000 }), "api", true, 429],
  [new sdk.AuthenticationError("cursor-secret", { status: 401 }), "config", false, 401],
  [new sdk.ConfigurationError("private diff", { status: 400 }), "config", false, 400],
  [Object.assign(new Error("private diff"), { code: "ECONNRESET" }), "api", true, undefined],
  [Object.assign(new Error("private diff"), { code: 42 }), "api", false, undefined],
  [new Error("cursor-secret"), "api", false, undefined],
] as const)("sanitizes SDK failure %# without exposing credentials", async (error, kind, retryable, status) => {
  const { create } = fixture();
  create.mockRejectedValueOnce(error);
  const actual = await client.generate(question).catch(err => err);
  expect(actual).toMatchObject({ kind, retryable, status });
  if (status === 429) expect(actual.retryAfterMs).toBe(15000);
  expect(String(actual)).not.toMatch(/private diff|cursor-secret/);
});

it.each([
  ["unavailable", "api", true],
  ["connection_stalled", "api", true],
  ["resource_exhausted", "api", true],
  ["content_filter", "refused", false],
  ["permission_denied", "config", false],
  ["unauthorized", "config", false],
  ["forbidden", "config", false],
  ["run_limit_reached", "truncated", false],
  ["structured_output_schema_mismatch", "invalid_output", false],
  ["unexpected", "api", false],
] as const)("classifies %s without accepting partial output", async (code, kind, retryable) => {
  const { wait, close } = fixture();
  wait.mockResolvedValueOnce({ status: "error", error: { code, message: "private diff" }, result: '{"ok":true}' });
  await expect(client.generate(question)).rejects.toMatchObject({ kind, retryable });
  expect(close).toHaveBeenCalledTimes(1);
});

it.each(["", "private diff", '{"ok":"wrong type"}'])("rejects invalid structured output %#", async result => {
  const { wait } = fixture();
  wait.mockResolvedValueOnce({ status: "finished", result });
  await expect(client.generate(question)).rejects.toMatchObject({ kind: "invalid_output", retryable: false });
});

it("rejects over-budget output even if the SDK considers the run complete", async () => {
  fixture();
  await expect(client.generate({ ...question, maxOutputTokens: 8 })).rejects.toMatchObject({ kind: "truncated", retryable: false });
});

it("stops before starting an agent when credentials, time or request budget are missing", async () => {
  expect(() => new CursorProvider({ apiKey: "", model: "composer-2" })).toThrow(/key/);
  const exhausted = new Error("budget");
  const beforeRequest = vi.fn(() => { throw exhausted; });
  const cancelled = new Error("cancelled");
  await expect(client.generate({ ...question, beforeRequest, signal: AbortSignal.abort(cancelled) })).rejects.toBe(cancelled);
  expect(beforeRequest).not.toHaveBeenCalled();
  await expect(client.generate({ ...question, beforeRequest })).rejects.toBe(exhausted);
  const controller = new AbortController();
  await expect(client.generate({ ...question, beforeRequest: () => controller.abort(cancelled), signal: controller.signal })).rejects.toBe(cancelled);
  expect(fork).not.toHaveBeenCalled();
});

it("cancels an in-flight run, closes the agent and propagates the deadline", async () => {
  const controller = new AbortController();
  const deadline = new DOMException("deadline", "TimeoutError");
  const { wait, cancel, close } = fixture();
  wait.mockImplementationOnce(async () => {
    controller.abort(deadline);
    return { status: "finished", result: '{"ok":true}' };
  });
  await expect(client.generate({ ...question, signal: controller.signal })).rejects.toBe(deadline);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

it("force-stops a stalled SDK startup and cleans up its temporary directory", async () => {
  const controller = new AbortController();
  const { create } = fixture();
  create.mockImplementationOnce(() => {
    controller.abort();
    return new Promise(() => {});
  });
  await expect(client.generate({ ...question, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
});
