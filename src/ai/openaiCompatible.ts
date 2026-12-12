/**
 * Any provider that speaks OpenAI's Chat Completions API: OpenAI itself, xAI (Grok),
 * Google Gemini, OpenRouter, Ollama, vLLM, LM Studio, Azure OpenAI and many more.
 *
 * Providers differ in what they support, so this adapter adapts:
 *  - structured output: "json_schema" (enforced by the provider) -> "json_object" -> "prompt"
 *    (schema in the instructions). If the provider rejects one, it steps down once and remembers.
 *  - reasoning effort: sent only when enabled; dropped for good if the model rejects it.
 * Whatever the mode, the reply is validated against the schema; a malformed reply gets one
 * corrective retry before giving up.
 */
import OpenAI from "openai";
import type { ChatCompletionCreateParamsNonStreaming, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { describeZodError, extractJson, schemaInstruction, toStrictJsonSchema } from "./schema.js";
import { AiError, type AiProvider, type StructuredRequest, type StructuredResult } from "./types.js";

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

  constructor(private opts: OpenAiCompatibleOptions) {
    this.provider = opts.provider;
    this.model = opts.model;
    this.mode = opts.structuredOutput;
    this.sendEffort = opts.reasoningEffort;
    this.client = new OpenAI({
      apiKey: opts.apiKey,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
      timeout: opts.timeoutMs ?? 10 * 60_000,
    });
  }

  /** The structured-output mode currently in use (it can step down after a rejection). */
  get structuredMode(): StructuredMode {
    return this.mode;
  }

  async generate<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const jsonSchema = toStrictJsonSchema(req.schema);
    const conversation: ChatCompletionMessageParam[] = [{ role: "user", content: req.prompt }];
    const usage = { input: 0, output: 0 };

    for (let attempt = 0; ; attempt++) {
      const res = await this.call(req, jsonSchema, conversation);
      usage.input += res.usage?.prompt_tokens ?? 0;
      usage.output += res.usage?.completion_tokens ?? 0;

      const choice = res.choices[0];
      if (!choice) throw new AiError("The provider returned no reply", "invalid_output", true);
      if (choice.message.refusal) throw new AiError(`The model declined: ${choice.message.refusal}`, "refused", false);
      if (choice.finish_reason === "content_filter") throw new AiError("The provider's content filter blocked the reply", "refused", false);
      if (choice.finish_reason === "length") {
        throw new AiError("The reply hit the output limit; the input may be too large for one pass", "truncated", false);
      }

      const text = choice.message.content ?? "";
      let problem: string;
      try {
        const parsed = req.schema.safeParse(extractJson(text));
        if (parsed.success) return { data: parsed.data, model: res.model || this.model, usage };
        problem = describeZodError(parsed.error);
      } catch (e) {
        problem = (e as Error).message;
      }

      if (attempt >= INVALID_OUTPUT_RETRIES) {
        throw new AiError(`The reply did not match the expected format: ${problem}`, "invalid_output", true);
      }
      // Show the model its reply and what was wrong with it, and ask once more.
      conversation.push(
        { role: "assistant", content: text },
        { role: "user", content: `That reply was not valid (${problem}). Reply again with only the corrected JSON object.` },
      );
    }
  }

  private async call(req: StructuredRequest<unknown>, jsonSchema: Record<string, unknown>, conversation: ChatCompletionMessageParam[]) {
    for (;;) {
      const params: ChatCompletionCreateParamsNonStreaming = {
        model: this.model,
        messages: [
          { role: "system", content: this.mode === "json_schema" ? req.system : req.system + schemaInstruction(jsonSchema) },
          ...conversation,
        ],
        ...(this.mode === "json_schema"
          ? { response_format: { type: "json_schema", json_schema: { name: req.schemaName, schema: jsonSchema, strict: true } } }
          : this.mode === "json_object"
            ? { response_format: { type: "json_object" } }
            : {}),
        ...(this.sendEffort ? { reasoning_effort: req.effort } : {}),
      };
      try {
        return await this.client.chat.completions.create(params);
      } catch (e) {
        if (!(e instanceof OpenAI.BadRequestError)) throw toAiError(e, this.provider);
        const msg = e.message.toLowerCase();
        // Adapt once to what this provider/model accepts, then remember it.
        if (this.sendEffort && msg.includes("reasoning")) {
          this.sendEffort = false;
          this.opts.onWarning?.(`${this.provider}/${this.model} rejected reasoning_effort; sending requests without it`);
          continue;
        }
        const next = NEXT_MODE[this.mode];
        if (next && /response_format|json_schema|json_object|schema|structured/.test(msg)) {
          this.opts.onWarning?.(`${this.provider}/${this.model} rejected "${this.mode}" output; switching to "${next}"`);
          this.mode = next;
          continue;
        }
        throw toAiError(e, this.provider);
      }
    }
  }
}

function toAiError(e: unknown, provider: string): unknown {
  if (e instanceof OpenAI.APIConnectionError) return new AiError(`${provider} API unreachable: ${e.message}`, "api", true);
  if (e instanceof OpenAI.APIError) {
    const retryable = e instanceof OpenAI.RateLimitError || e instanceof OpenAI.InternalServerError;
    return new AiError(`${provider} API error ${e.status}: ${e.message}`, "api", retryable, e.status);
  }
  return e;
}
