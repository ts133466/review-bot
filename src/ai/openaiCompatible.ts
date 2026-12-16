/**
 * Any provider that speaks OpenAI's Chat Completions API: OpenAI itself, xAI (Grok),
 * Google Gemini, OpenRouter, Ollama, vLLM, LM Studio, Azure OpenAI and many more.
 *
 * Providers differ in what they support, so this adapter adapts:
 *  - structured output: "json_schema" (enforced by the provider) -> "json_object" -> "prompt"
 *    (schema in the instructions). If the provider rejects one, it steps down once and remembers.
 *  - reasoning effort: sent only when enabled. If the model rejects "max" or "xhigh" it steps
 *    down one level; if it rejects "high" or lower, it stops sending it.
 *  - token use in streamed replies (`stream_options`): dropped if the server rejects it.
 * Each step-down happens once and is remembered. Whatever the mode, the reply is validated
 * against the schema; a malformed reply gets one corrective retry before giving up.
 * Replies are streamed, so slow reasoning models don't run into HTTP timeouts.
 */
import OpenAI from "openai";
import type { ChatCompletionChunk, ChatCompletionCreateParamsStreaming, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { describeZodError, extractJson, schemaInstruction, toStrictJsonSchema } from "./schema.js";
import { AiError, EFFORTS, type AiProvider, type Effort, type StructuredRequest, type StructuredResult } from "./types.js";

export const STRUCTURED_MODES = ["json_schema", "json_object", "prompt"] as const;
export type StructuredMode = (typeof STRUCTURED_MODES)[number];

export interface OpenAiCompatibleOptions {
  /** Preset name, for logs and comments. */
  provider: string;
  model: string;
  apiKey: string;
  baseURL?: string;
  structuredOutput: StructuredMode;
  reasoningEffort: boolean;
  maxRetries?: number;
  timeoutMs?: number;
  /** Called when the adapter has to fall back to a simpler mode. */
  onWarning?: (message: string) => void;
}

const NEXT_MODE: Record<StructuredMode, StructuredMode | null> = { json_schema: "json_object", json_object: "prompt", prompt: null };
const INVALID_OUTPUT_RETRIES = 1;

export class OpenAiCompatibleProvider implements AiProvider {
  readonly provider: string;
  readonly model: string;
  private client: OpenAI;
  private mode: StructuredMode;
  private sendEffort: boolean;
  private effortCap: Effort = "max";
  private streamUsage = true;

  constructor(private opts: OpenAiCompatibleOptions) {
    this.provider = opts.provider;
    this.model = opts.model;
    this.mode = opts.structuredOutput;
    this.sendEffort = opts.reasoningEffort;
    this.client = new OpenAI({
      apiKey: opts.apiKey,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
      // With streaming this only limits the wait for the reply to start.
      timeout: opts.timeoutMs ?? 10 * 60_000,
    });
  }
  /** The structured-output mode currently in use (it can step down after a rejection). */
  get structuredMode(): StructuredMode {
    return this.mode;
  }

  /** The highest effort currently sent as `reasoning_effort`, or null if it isn't sent. */
  get reasoningEffortCap(): Effort | null {
    return this.sendEffort ? this.effortCap : null;
  }

  async generate<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const jsonSchema = toStrictJsonSchema(req.schema);
    const conversation: ChatCompletionMessageParam[] = [{ role: "user", content: req.prompt }];
    const usage = { input: 0, output: 0 };

    for (let attempt = 0; ; attempt++) {
      const reply = await this.call(req, jsonSchema, conversation);
      usage.input += reply.usage?.prompt_tokens ?? 0;
      usage.output += reply.usage?.completion_tokens ?? 0;

      if (reply.refusal) throw new AiError(`The model declined: ${reply.refusal}`, "refused", false);
      if (!reply.finishReason) throw new AiError("The provider stream ended early", "api", true);
      if (reply.finishReason === "content_filter") throw new AiError("The provider's content filter blocked the reply", "refused", false);
      if (reply.finishReason === "length") {
        throw new AiError("The reply hit the output limit; the input may be too large for one pass", "truncated", false);
      }

      let problem: string;
      try {
        const parsed = req.schema.safeParse(extractJson(reply.content));
        if (parsed.success) return { data: parsed.data, model: reply.model || this.model, effectiveEffort: reply.effort, usage };
        problem = describeZodError(parsed.error);
      } catch (e) {
        problem = (e as Error).message;
      }

      if (attempt >= INVALID_OUTPUT_RETRIES) {
        // Not retryable: this model has already been asked to fix it, and re-running the job
        // would pay for the whole input again with little chance of a different outcome.
        throw new AiError(`The reply did not match the expected format: ${problem}`, "invalid_output", false);
      }
      // Show the model its reply and what was wrong with it, and ask once more.
      conversation.push(
        { role: "assistant", content: reply.content },
        { role: "user", content: `That reply was not valid (${problem}). Reply again with only the corrected JSON object.` },
      );
    }
  }

  /** Sends one request, adapting to what the provider accepts. Streams, so long replies don't hit HTTP timeouts. */
  private async call(req: StructuredRequest<unknown>, jsonSchema: Record<string, unknown>, conversation: ChatCompletionMessageParam[]): Promise<Reply> {
    for (;;) {
      // Read the shared settings once: other requests may change them while this one runs.
      const mode = this.mode;
      const effort = this.sendEffort ? lowerEffort(req.effort, this.effortCap) : null;
      const streamUsage = this.streamUsage;
      const params: ChatCompletionCreateParamsStreaming = {
        model: this.model,
        stream: true,
        // OpenAI reasoning models reject the older max_tokens field. Other servers commonly require it.
        ...(this.provider === "openai" ? { max_completion_tokens: req.maxOutputTokens } : { max_tokens: req.maxOutputTokens }),
        ...(streamUsage ? { stream_options: { include_usage: true } } : {}),
        messages: [{ role: "system", content: mode === "json_schema" ? req.system : req.system + schemaInstruction(jsonSchema) }, ...conversation],
        ...(mode === "json_schema"
          ? { response_format: { type: "json_schema", json_schema: { name: req.schemaName, schema: jsonSchema, strict: true } } }
          : mode === "json_object"
            ? { response_format: { type: "json_object" } }
            : {}),
        ...(effort ? { reasoning_effort: effort } : {}),
      };

      let reply: Reply;
      req.signal?.throwIfAborted();
      req.beforeRequest?.();
      try {
        const stream = await this.client.chat.completions.create(params, { signal: req.signal, maxRetries: req.maxRetries });
        reply = await collect(stream, effort);
      } catch (e) {
        req.signal?.throwIfAborted();
        if (e instanceof OpenAI.BadRequestError && this.adaptTo(e, { mode, effort, streamUsage })) continue;
        throw toAiError(e, this.provider);
      }
      // The SDK can finish iteration normally on abort, even with parseable partial JSON.
      req.signal?.throwIfAborted();
      return reply;
    }
  }

  /**
   * After a 400, steps down whatever the provider rejected and returns true to try again.
   * Each change only moves down from what the failed request sent, so requests failing at
   * the same time don't step down twice.
   */
  private adaptTo(e: InstanceType<typeof OpenAI.BadRequestError>, sent: { mode: StructuredMode; effort: Effort | null; streamUsage: boolean }): boolean {
    const msg = e.message.toLowerCase();
    const warn = (m: string) => this.opts.onWarning?.(`${this.provider}/${this.model} ${m}`);

    if (sent.streamUsage && (e.param === "stream_options" || msg.includes("stream_options"))) {
      if (this.streamUsage) warn("rejected stream_options; token use won't be reported");
      this.streamUsage = false;
      return true;
    }
    if (sent.effort && (e.param === "reasoning_effort" || msg.includes("reasoning"))) {
      const below = EFFORT_DOWN[sent.effort];
      if (below) {
        // e.g. "max" isn't supported by this model: try "xhigh", then "high".
        if (EFFORTS.indexOf(below) < EFFORTS.indexOf(this.effortCap)) {
          warn(`rejected reasoning_effort "${sent.effort}"; using "${below}" at most`);
          this.effortCap = below;
        }
      } else if (this.sendEffort) {
        warn("rejected reasoning_effort; sending requests without it");
        this.sendEffort = false;
      }
      return true;
    }
    const next = NEXT_MODE[sent.mode];
    if (next && /response_format|json_schema|json_object|schema|structured/.test(msg)) {
      if (this.mode === sent.mode) {
        warn(`rejected "${sent.mode}" output; switching to "${next}"`);
        this.mode = next;
      }
      return true;
    }
    return false;
  }
}

interface Reply {
  effort: Effort | null;
  content: string;
  refusal: string;
  finishReason: string | null;
  model: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

/** Joins a streamed reply back together. */
async function collect(stream: AsyncIterable<ChatCompletionChunk>, effort: Effort | null): Promise<Reply> {
  const reply: Reply = { effort, content: "", refusal: "", finishReason: null, model: "" };
  for await (const chunk of stream) {
    reply.model ||= chunk.model;
    if (chunk.usage) reply.usage = chunk.usage;
    const choice = chunk.choices[0];
    if (!choice) continue;
    reply.content += choice.delta?.content ?? "";
    reply.refusal += choice.delta?.refusal ?? "";
    if (choice.finish_reason) reply.finishReason = choice.finish_reason;
  }
  return reply;
}

/** One level below each effort, for models that don't accept the top levels. "high" and below: stop sending it. */
const EFFORT_DOWN: Record<Effort, Effort | null> = { max: "xhigh", xhigh: "high", high: null, medium: null, low: null };

function lowerEffort(a: Effort, b: Effort): Effort {
  return EFFORTS.indexOf(a) <= EFFORTS.indexOf(b) ? a : b;
}

function toAiError(e: unknown, provider: string): unknown {
  // Node's fetch can report a lost socket during streaming as a raw TypeError.
  if (e instanceof OpenAI.APIConnectionError || (e instanceof TypeError && /^(terminated|fetch failed)$/i.test(e.message))) {
    return new AiError(`${provider} API unreachable`, "api", true);
  }
  if (e instanceof OpenAI.APIError) return AiError.fromApi(provider, e);
  return e;
}
