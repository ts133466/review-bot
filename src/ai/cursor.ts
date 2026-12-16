/** One tool-free local Cursor agent per request. Inference still runs at Cursor. */
import { fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractJson, schemaInstruction, toStrictJsonSchema } from "./schema.js";
import { AiError, type AiErrorKind, type AiProvider, type StructuredRequest, type StructuredResult } from "./types.js";

interface CursorOptions {
  model: string;
  apiKey: string;
}
interface CursorInput extends CursorOptions {
  prompt: string;
  maxOutputTokens: number;
}
type Failure = { kind: AiErrorKind; retryable: boolean; status?: number; retryAfterMs?: number };
type Reply = Failure | { text: string; model: string; usage: { input: number; output: number } };

export class CursorProvider implements AiProvider {
  readonly provider = "cursor";
  readonly model: string;
  readonly #apiKey: string;

  constructor({ model, apiKey }: CursorOptions) {
    if (!apiKey?.trim() || !model?.trim()) throw new AiError("Cursor requires an API key and model", "config", false);
    this.model = model;
    this.#apiKey = apiKey;
  }

  async generate<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const signal = req.signal ?? AbortSignal.timeout(120_000);
    signal.throwIfAborted();
    // Cursor's native outputSchema is limited to specific model families. Validate every model locally.
    const prompt = req.system + schemaInstruction(toStrictJsonSchema(req.schema)) + "\n\n" + req.prompt;
    const cwd = await mkdtemp(join(tmpdir(), "review-cursor-"));
    try {
      signal.throwIfAborted();
      req.beforeRequest?.();
      const reply = await isolatedRun({
        apiKey: this.#apiKey, model: this.model, prompt, maxOutputTokens: req.maxOutputTokens ?? 8192,
      }, cwd, signal);
      signal.throwIfAborted();
      if ("kind" in reply) throw new AiError("Cursor request failed", reply.kind, reply.retryable, reply.status, reply.retryAfterMs);
      try {
        const data = req.schema.parse(extractJson(reply.text));
        // Model parameter names vary by Cursor catalog entry. Never claim an effort level we did not set.
        return { data, model: reply.model, usage: reply.usage, effectiveEffort: null };
      } catch {
        throw new AiError("Cursor returned invalid structured output", "invalid_output", false);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 2 });
    }
  }
}

// The SDK writes local state and transcripts even with a virtual workspace. Give it a
// private home and no GitLab secrets. Pass the API key and prompt only through IPC.
const CHILD = "--cursor-sdk-run";
async function isolatedRun(input: CursorInput, cwd: string, signal: AbortSignal): Promise<Reply> {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = { HOME: cwd, TMPDIR: cwd };
  for (const key of ["PATH", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = fork(new URL(import.meta.url), [CHILD], {
    cwd, env, stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: import.meta.url.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let forceStop: NodeJS.Timeout | undefined;
  const abort = () => {
    child.kill("SIGTERM");
    // Agent.create and send have no AbortSignal option. Bound cleanup even when the SDK stalls.
    forceStop = setTimeout(() => child.kill("SIGKILL"), 250);
  };
  try {
    let reply: Reply | undefined;
    child.once("message", (message: Reply) => { reply = message; });
    child.once("error", () => child.kill("SIGKILL"));
    signal.addEventListener("abort", abort, { once: true });
    child.send(input);
    await closed;
    signal.throwIfAborted();
    if (!reply) throw new AiError("Cursor process ended without a result", "api", false);
    return reply;
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(forceStop);
  }
}

type CursorSdk = typeof import("@cursor/sdk");

// Never forward SDK messages, causes, request bodies or raw exception objects.
function failure(sdk: CursorSdk, error: unknown): Failure {
  const sdkError = error instanceof sdk.CursorSdkError ? error : undefined;
  const rawCode = (error as { code?: unknown } | null)?.code;
  const code = typeof rawCode === "string" ? rawCode.toLowerCase() : "";
  const status = sdkError?.status;
  if (["refusal", "refused", "content_filter", "safety_refusal", "policy_violation"].includes(code)) {
    return { kind: "refused", retryable: false };
  }
  if (code === "run_limit_reached" || code === "max_tokens") return { kind: "truncated", retryable: false };
  if (code.startsWith("structured_output_")) return { kind: "invalid_output", retryable: false };
  if (error instanceof sdk.AuthenticationError || error instanceof sdk.ConfigurationError ||
      status === 401 || status === 403 || ["unauthenticated", "unauthorized", "forbidden", "permission_denied",
        "invalid_argument", "bad_model_name", "bad_api_key"].includes(code)) {
    return { kind: "config", retryable: false, status };
  }
  const rateLimited = error instanceof sdk.RateLimitError || ["rate_limited", "resource_exhausted", "api_key_rate_limit"].includes(code);
  const retryable = status !== undefined
    ? status === 408 || status === 429 || (status >= 500 && status < 600)
    : rateLimited || error instanceof sdk.NetworkError || ["unavailable", "internal", "timeout", "deadline_exceeded",
      "connection_stalled", "econnreset", "econnrefused", "etimedout", "eai_again"].includes(code);
  return { kind: "api", retryable, status: status ?? (rateLimited ? 429 : undefined), retryAfterMs: sdkError?.retryAfterMs };
}

/** @internal Executed in the isolated child. No repository, host filesystem, web, MCP or shell tools. */
export async function runCursorSdk(input: CursorInput, cwd: string, signal: AbortSignal): Promise<Reply> {
  const sdk = await import("@cursor/sdk");
  try {
    signal.throwIfAborted();
    const agent = await sdk.Agent.create({
      apiKey: input.apiKey, model: { id: input.model }, tools: [],
      local: {
        cwd, fs: sdk.emptyFs(), store: new sdk.JsonlLocalAgentStore(cwd),
        settingSources: [], enableAgentRetries: false,
        onToolApproval: async () => ({ kind: "rejected", reason: "Text only", interrupt: true }),
      },
    });
    try {
      signal.throwIfAborted();
      const run = await agent.send(input.prompt, { limits: { maxSteps: 1, maxOutputTokens: input.maxOutputTokens } });
      const cancel = () => { void run.cancel().catch(() => {}); };
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
      try {
        const result = await run.wait();
        if (result.status !== "finished") return failure(sdk, result.error);
        if (!result.result) return { kind: "invalid_output", retryable: false };
        // Cursor checks limits after a model call, so a single step can exceed the requested cap.
        if ((result.usage?.outputTokens ?? 0) > input.maxOutputTokens) return { kind: "truncated", retryable: false };
        return {
          text: result.result, model: result.model?.id ?? input.model,
          usage: { input: result.usage?.inputTokens ?? 0, output: result.usage?.outputTokens ?? 0 },
        };
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    } finally {
      agent.close();
    }
  } catch (error) {
    return failure(sdk, error);
  }
}

if (process.send && process.argv[2] === CHILD) {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("disconnect", () => process.exit(1));
  process.once("message", async (input: CursorInput) => {
    const reply = await runCursorSdk(input, process.cwd(), controller.signal).catch(() => ({ kind: "config", retryable: false }));
    process.send!(reply, () => process.exit(0));
  });
}
