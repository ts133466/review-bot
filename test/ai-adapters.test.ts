import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AiError, createProvider } from "../src/ai/index.js";

const question = {
  schema: z.object({ ok: z.boolean() }), schemaName: "code_review",
  system: "S", prompt: "P", effort: "medium" as const, maxOutputTokens: 1024, maxRetries: 0,
};

let respond: (res: ServerResponse) => void;
const bodies: Record<string, unknown>[] = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  bodies.push(JSON.parse(body));
  respond(res);
});
let baseURL: string;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  server.closeAllConnections();
});
beforeEach(() => {
  bodies.length = 0;
  respond = (res) => res.writeHead(500).end();
});

const claudeEvent = (type: string, fields: object = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const messageStart = claudeEvent("message_start", {
  message: {
    id: "msg", role: "assistant", type: "message", model: "served-model", content: [],
    stop_reason: null, usage: { input_tokens: 9, output_tokens: 0 },
  },
});
const firstChunk = {
  anthropic: messageStart,
  // Deliberately valid JSON. Neither a lost socket nor cancellation should accept it.
  openai: `data: ${JSON.stringify({ model: "m", choices: [{ index: 0, delta: { content: '{"ok":true}' }, finish_reason: null }] })}\n\n`,
};

describe.each(["anthropic", "openai"] as const)("%s SDK over HTTP", (provider) => {
  // Client-level retries are deliberately on. The request overrides them.
  const client = () => createProvider({ provider, model: "test", apiKey: "test", baseURL, maxRetries: 2 });

  it.each([408, 429, 503, 401])("classifies HTTP %i after a single request and reads Retry-After", async (status) => {
    respond = (res) => res.writeHead(status, { "content-type": "application/json", "retry-after": "17" })
      .end(JSON.stringify({ error: { type: "api_error", message: "details" } }));
    const beforeRequest = vi.fn();
    await expect(client().generate({ ...question, beforeRequest })).rejects.toMatchObject({
      status, retryable: status !== 401, kind: "api", retryAfterMs: 17_000,
    });
    expect(beforeRequest).toHaveBeenCalledTimes(1);
    expect(bodies).toHaveLength(1);
  });

  it("checks cancellation before charging the request budget and preserves budget exceptions", async () => {
    const cancelled = new Error("cancelled");
    const exhausted = new Error("exhausted");
    const beforeRequest = vi.fn(() => { throw exhausted; });
    const ai = client();
    await expect(ai.generate({ ...question, beforeRequest, signal: AbortSignal.abort(cancelled) })).rejects.toBe(cancelled);
    expect(beforeRequest).not.toHaveBeenCalled();
    await expect(ai.generate({ ...question, beforeRequest })).rejects.toBe(exhausted);
    expect(beforeRequest).toHaveBeenCalledTimes(1);
    expect(bodies).toHaveLength(0);
  });

  it("closes a stalled stream and propagates the caller's deadline without a corrective retry", async () => {
    const controller = new AbortController();
    const deadline = new DOMException("review deadline", "TimeoutError");
    const closed = vi.fn();
    respond = (res) => {
      res.once("close", closed);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(firstChunk[provider], () => setTimeout(() => controller.abort(deadline), 30));
    };
    await expect(client().generate({ ...question, signal: controller.signal })).rejects.toBe(deadline);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    expect(bodies).toHaveLength(1);
  });

  it.each(["disconnect", "early EOF", "overload event"])("treats a midstream %s as temporary", async (failure) => {
    respond = (res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(firstChunk[provider], () => {
        if (failure === "disconnect") res.destroy();
        else if (failure === "early EOF") res.end();
        else res.end(claudeEvent("error", { error: { type: "overloaded_error", message: "busy" } }));
      });
    };
    await expect(client().generate(question)).rejects.toMatchObject({ kind: "api", retryable: true });
    expect(bodies).toHaveLength(1);
  });
});

it("uses the Claude token and effort limits and reserves server-side fallback for non-review tasks", async () => {
  const ai = createProvider({ provider: "anthropic", model: "test", apiKey: "test", baseURL });
  respond = (res) => res.writeHead(200, { "content-type": "text/event-stream" }).end([
    messageStart,
    claudeEvent("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    claudeEvent("content_block_delta", { index: 0, delta: { type: "text_delta", text: '{"ok":true}' } }),
    claudeEvent("content_block_stop", { index: 0 }),
    claudeEvent("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }),
    claudeEvent("message_stop"),
  ].join(""));
  expect(await ai.generate(question)).toMatchObject({ model: "served-model", effectiveEffort: "medium" });
  expect(bodies[0]).toMatchObject({ max_tokens: 1024, output_config: { effort: "medium" } });
  expect(bodies[0]?.fallbacks).toBeUndefined();
  await ai.generate({ ...question, schemaName: "release_note_entry" });
  expect(bodies[1]?.fallbacks).toBe("default");
});

it("stops after a Claude review refusal", async () => {
  const ai = createProvider({ provider: "anthropic", model: "test", apiKey: "test", baseURL });
  respond = (res) => res.writeHead(200, { "content-type": "text/event-stream" }).end([
    messageStart,
    claudeEvent("message_delta", { delta: { stop_reason: "refusal" }, usage: { output_tokens: 0 } }),
    claudeEvent("message_stop"),
  ].join(""));
  await expect(ai.generate(question)).rejects.toMatchObject({ kind: "refused", retryable: false });
  expect(bodies).toHaveLength(1);
});

it("parses a Retry-After HTTP date and ignores an invalid duration", () => {
  const read = (value: string) => AiError.fromApi("test", { status: 429, headers: new Headers({ "retry-after": value }) }).retryAfterMs;
  const start = Date.now();
  const target = Math.floor(start / 1000) * 1000 + 60_000;
  const ms = read(new Date(target).toUTCString());
  expect(ms).toBeGreaterThanOrEqual(target - Date.now());
  expect(ms).toBeLessThanOrEqual(target - start);
  expect(read("-1")).toBeUndefined();
});
