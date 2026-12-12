import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AiError, createAiClients, createProvider, resolveSpecs, type AiSettings } from "../src/ai/index.js";
import { OpenAiCompatibleProvider } from "../src/ai/openaiCompatible.js";
import { extractJson, toStrictJsonSchema } from "../src/ai/schema.js";
import { writeChatCompletion } from "./helpers.js";

const Schema = z.object({
  verdict: z.enum(["ok", "bad"]),
  note: z.string().nullable().describe("why"),
  items: z.array(z.object({ n: z.number().int() })),
});
const good = { verdict: "ok", note: null, items: [{ n: 1 }] };

describe("schema helpers", () => {
  it("produces a strict JSON Schema", () => {
    const s = toStrictJsonSchema(Schema) as any;
    expect(s.$schema).toBeUndefined();
    expect(s.additionalProperties).toBe(false);
    expect(s.required).toEqual(["verdict", "note", "items"]);
    expect(s.properties.items.items).toMatchObject({ additionalProperties: false, required: ["n"] });
    expect(s.properties.items.items.properties.n).toEqual({ type: "integer" }); // no ±2^53 bounds
    expect(s.properties.note.description).toBe("why");
  });

  it("finds JSON in fenced or chatty replies", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Sure! Here it is: {"a":{"b":2}} Hope that helps.')).toEqual({ a: { b: 2 } });
    expect(() => extractJson("no json here")).toThrow();
  });

  it("keeps code blocks inside string fields intact", () => {
    const withSnippet = { body: "Use this instead:\n```ts\nconst x = 1;\n```\nand ```y``` too" };
    const raw = JSON.stringify(withSnippet);
    expect(extractJson(raw)).toEqual(withSnippet);
    expect(extractJson("```json\n" + raw + "\n```")).toEqual(withSnippet);
    expect(extractJson("Here you go:\n" + raw)).toEqual(withSnippet);
  });
});

describe("settings", () => {
  const base: AiSettings = { AI_PROVIDER: "anthropic" };

  it("defaults to Claude for every task", () => {
    const s = resolveSpecs(base, {});
    expect(s.review).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5" });
    expect(s.changelog).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5" });
  });

  it("uses presets for URL, key variable and quirks", () => {
    const s = resolveSpecs({ AI_PROVIDER: "xai", AI_MODEL: "grok-4" }, { XAI_API_KEY: "xk" });
    expect(s.review).toMatchObject({ provider: "xai", model: "grok-4", apiKey: "xk", baseURL: "https://api.x.ai/v1", structuredOutput: "json_schema", reasoningEffort: false });
    const o = resolveSpecs({ AI_PROVIDER: "openai", AI_MODEL: "gpt-5" }, { OPENAI_API_KEY: "ok" });
    expect(o.e2e).toMatchObject({ baseURL: undefined, reasoningEffort: true });
  });

  it("lets each task use its own provider and model", () => {
    const s = resolveSpecs(
      { ...base, AI_MODEL: "claude-opus-5-5", CHANGELOG_PROVIDER: "openai", CHANGELOG_MODEL: "gpt-5-mini", E2E_MODEL: "claude-sonnet-5-5" },
      { OPENAI_API_KEY: "ok" },
    );
    expect(s.review).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5" });
    expect(s.e2e).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5-5" });
    expect(s.changelog).toMatchObject({ provider: "openai", model: "gpt-5-mini", apiKey: "ok" });
  });

  it("applies AI_* overrides only to the default provider", () => {
    const s = resolveSpecs(
      { AI_PROVIDER: "openai-compatible", AI_MODEL: "llama", AI_BASE_URL: "http://vllm:8000/v1", AI_STRUCTURED_OUTPUT: "json_object", AI_REASONING_EFFORT: "on", REVIEW_PROVIDER: "anthropic" },
      {},
    );
    expect(s.e2e).toMatchObject({ provider: "openai-compatible", baseURL: "http://vllm:8000/v1", structuredOutput: "json_object", reasoningEffort: true });
    expect(s.review).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", baseURL: undefined });
  });

  it("explains what's missing", () => {
    expect(() => resolveSpecs({ AI_PROVIDER: "openai" }, { OPENAI_API_KEY: "k" })).toThrow("Set AI_MODEL to a OpenAI (ChatGPT models) model, e.g. AI_MODEL=gpt-5");
    expect(() => resolveSpecs({ AI_PROVIDER: "xai", AI_MODEL: "grok-4" }, {})).toThrow("Set XAI_API_KEY (or AI_API_KEY)");
    expect(() => resolveSpecs({ ...base, REVIEW_PROVIDER: "gemini" }, { GEMINI_API_KEY: "g" })).toThrow("Set REVIEW_MODEL");
    expect(() => resolveSpecs({ AI_PROVIDER: "openai-compatible", AI_MODEL: "m" }, {})).toThrow("Set AI_BASE_URL");
    // A REVIEW_MODEL=claude-... left over in an old .env, after switching to OpenAI:
    expect(() => resolveSpecs({ AI_PROVIDER: "openai", AI_MODEL: "gpt-5", REVIEW_MODEL: "claude-opus-5-5" }, { OPENAI_API_KEY: "k" })).toThrow(
      "REVIEW_MODEL=claude-opus-5-5 is a Claude model, but the review task uses OpenAI (ChatGPT models). Remove REVIEW_MODEL or set it to a OpenAI (ChatGPT models) model (e.g. gpt-5), or set REVIEW_PROVIDER=anthropic.",
    );
    expect(() => resolveSpecs({ AI_PROVIDER: "xai", AI_MODEL: "claude-opus-5-5" }, { XAI_API_KEY: "k" })).toThrow("AI_MODEL=claude-opus-5-5 is a Claude model");
    // ...but a custom gateway may well serve Claude under that name.
    expect(resolveSpecs({ AI_PROVIDER: "openai-compatible", AI_MODEL: "claude-opus-5-5", AI_BASE_URL: "http://gw/v1" }, {}).review.model).toBe("claude-opus-5-5");
    // A local Ollama needs no key.
    expect(resolveSpecs({ AI_PROVIDER: "ollama", AI_MODEL: "qwen" }, {}).review.apiKey).toBeUndefined();
  });

  it("shares one client between tasks with identical settings", () => {
    const ai = createAiClients({ ...base, CHANGELOG_MODEL: "claude-haiku-5-5" }, { ANTHROPIC_API_KEY: "a" });
    expect(ai.review).toBe(ai.e2e);
    expect(ai.changelog).not.toBe(ai.review);
    expect(ai.changelog.model).toBe("claude-haiku-5-5");
  });
});

// ---- OpenAI-compatible adapter against a scripted fake server ----
type Reply = { status?: number; body: any };
let script: Reply[] = [];
/** When set, answers every request instead of the script. */
let handler: ((request: any) => Reply) | undefined;
const requests: any[] = [];
const completion = (content: string, extra: object = {}) => ({
  body: {
    id: "c", object: "chat.completion", created: 0, model: "served-model",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content, refusal: null }, ...extra }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  },
});
const apiError = (status: number, message: string, param: string | null = null): Reply => ({
  status,
  body: { error: { message, type: "invalid_request_error", param } },
});

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s ? JSON.parse(s) : undefined));
  });
}
const server = createServer(async (req, res: ServerResponse) => {
  const request = await readBody(req);
  requests.push(request);
  const next = handler ? handler(request) : (script.shift() ?? apiError(500, "script exhausted"));
  if (next.status && next.status !== 200) res.writeHead(next.status, { "content-type": "application/json" }).end(JSON.stringify(next.body));
  else writeChatCompletion(res, request, next.body);
});
let url = "";
beforeAll(() => new Promise<void>((r) => server.listen(0, "127.0.0.1", () => ((url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`), r()))));
afterAll(() => server.close());
beforeEach(() => {
  script = [];
  handler = undefined;
  requests.length = 0;
});

const provider = (over: Partial<ConstructorParameters<typeof OpenAiCompatibleProvider>[0]> = {}) =>
  new OpenAiCompatibleProvider({ provider: "openai", model: "gpt-test", apiKey: "k", baseURL: url, structuredOutput: "json_schema", reasoningEffort: true, maxRetries: 0, ...over });
const ask = (p: OpenAiCompatibleProvider, effort: "high" | "max" = "high") =>
  p.generate({ system: "SYS", prompt: "PROMPT", schema: Schema, schemaName: "t", effort });

describe("OpenAI-compatible adapter", () => {
  it("streams a strict json_schema request with reasoning effort, and validates the reply", async () => {
    script = [completion(JSON.stringify(good))];
    const res = await ask(provider());
    expect(res).toEqual({ data: good, model: "served-model", usage: { input: 10, output: 5 } });
    const r = requests[0];
    expect(r.messages).toEqual([{ role: "system", content: "SYS" }, { role: "user", content: "PROMPT" }]);
    expect(r.response_format.json_schema).toMatchObject({ name: "t", strict: true, schema: { additionalProperties: false } });
    expect(r.reasoning_effort).toBe("high");
    expect(r.stream).toBe(true);
    expect(r.stream_options).toEqual({ include_usage: true });
  });

  it("stops asking for streamed token use if the server rejects stream_options", async () => {
    const p = provider();
    script = [apiError(400, "Unrecognized request argument supplied: stream_options"), completion(JSON.stringify(good))];
    const res = await ask(p);
    expect(res.data).toEqual(good);
    expect(res.usage).toEqual({ input: 0, output: 0 });
    expect(requests[1].stream_options).toBeUndefined();
    expect(requests[1].response_format.type).toBe("json_schema"); // nothing else stepped down
  });

  it("asks once more when the reply doesn't match the schema", async () => {
    script = [completion('{"verdict":"maybe"}'), completion("```json\n" + JSON.stringify(good) + "\n```")];
    const res = await ask(provider());
    expect(res.data).toEqual(good);
    expect(res.usage).toEqual({ input: 20, output: 10 });
    const retry = requests[1].messages;
    expect(retry[2]).toEqual({ role: "assistant", content: '{"verdict":"maybe"}' });
    expect(retry[3].content).toContain("That reply was not valid (verdict:");
  });

  it("gives up after the corrective retry, without re-queueing the job", async () => {
    script = [completion("nope"), completion("still nope")];
    await expect(ask(provider())).rejects.toMatchObject({ kind: "invalid_output", retryable: false });
    expect(requests).toHaveLength(2);
  });

  it("steps down to json_object when json_schema is rejected, and remembers", async () => {
    const p = provider();
    script = [apiError(400, "Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model."), completion(JSON.stringify(good))];
    await ask(p);
    expect(requests[1].response_format).toEqual({ type: "json_object" });
    expect(requests[1].messages[0].content).toContain("Reply with only a JSON object");
    expect(p.structuredMode).toBe("json_object");

    script = [completion(JSON.stringify(good))];
    await ask(p);
    expect(requests).toHaveLength(3); // no failed attempt the second time
  });

  it("steps a rejected max/xhigh effort down one level at a time", async () => {
    const p = provider();
    script = [
      // OpenAI names the parameter in `param`, not always in the message.
      apiError(400, "Invalid value: 'max'. Supported values are: 'low', 'medium', and 'high'.", "reasoning_effort"),
      apiError(400, "Invalid value for reasoning_effort: 'xhigh'"),
      completion(JSON.stringify(good)),
      completion(JSON.stringify(good)),
      completion(JSON.stringify(good)),
    ];
    await ask(p, "max");
    expect(requests.map((r) => r.reasoning_effort)).toEqual(["max", "xhigh", "high"]);
    expect(p.reasoningEffortCap).toBe("high");
    await ask(p, "max"); // remembered
    await ask(p, "high");
    expect(requests.slice(3).map((r) => r.reasoning_effort)).toEqual(["high", "high"]);
  });

  it("steps down once when concurrent requests are rejected together", async () => {
    const p = provider();
    const warnings: string[] = [];
    (p as any).opts.onWarning = (m: string) => warnings.push(m);
    handler = (r) => (r.response_format?.type === "json_schema" ? apiError(400, "response_format json_schema is not supported") : completion(JSON.stringify(good)));
    await Promise.all([ask(p), ask(p), ask(p)]);
    expect(p.structuredMode).toBe("json_object"); // not "prompt"
    expect(requests.filter((r) => r.response_format?.type === "json_object")).toHaveLength(3);
    expect(warnings).toHaveLength(1);
  });

  it("drops reasoning_effort for models that reject it", async () => {
    const p = provider();
    script = [apiError(400, "Unrecognized request argument: reasoning_effort"), completion(JSON.stringify(good)), completion(JSON.stringify(good))];
    await ask(p);
    await ask(p);
    expect(requests[0].reasoning_effort).toBe("high");
    expect(requests[1].reasoning_effort).toBeUndefined();
    expect(requests[2].reasoning_effort).toBeUndefined();
  });

  it("uses no response_format in prompt mode", async () => {
    script = [completion(JSON.stringify(good))];
    await ask(provider({ structuredOutput: "prompt", reasoningEffort: false }));
    expect(requests[0].response_format).toBeUndefined();
    expect(requests[0].reasoning_effort).toBeUndefined();
    expect(requests[0].messages[0].content).toMatch(/^SYS\n\nReply with only a JSON object/);
  });

  it("turns refusals, cut-off replies and API errors into AiError", async () => {
    script = [{ body: { ...completion("").body, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: null, refusal: "I can't help with that." } }] } }];
    await expect(ask(provider())).rejects.toMatchObject({ kind: "refused", retryable: false });

    script = [completion('{"verdict":', { finish_reason: "length" })];
    await expect(ask(provider())).rejects.toMatchObject({ kind: "truncated", retryable: false });

    script = [apiError(429, "Rate limit reached")];
    const err = await ask(provider()).catch((e) => e);
    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ kind: "api", retryable: true, status: 429 });

    script = [apiError(401, "Incorrect API key")];
    await expect(ask(provider())).rejects.toMatchObject({ kind: "api", retryable: false, status: 401 });
  });

  it("is what createProvider builds for every OpenAI-compatible preset", () => {
    for (const name of ["openai", "xai", "gemini", "openrouter", "ollama", "openai-compatible"] as const) {
      const p = createProvider({ provider: name, model: "m", apiKey: "k", baseURL: url });
      expect(p).toBeInstanceOf(OpenAiCompatibleProvider);
      expect(p.provider).toBe(name);
    }
  });
});
