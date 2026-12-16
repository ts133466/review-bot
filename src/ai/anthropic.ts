/** Claude, through the official Anthropic SDK. */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { AiError, type AiProvider, type StructuredRequest, type StructuredResult } from "./types.js";

export interface AnthropicOptions {
  model: string;
  apiKey?: string;
  baseURL?: string;
  maxRetries?: number;
}

export class AnthropicProvider implements AiProvider {
  readonly provider = "anthropic";
  readonly model: string;
  private client: Anthropic;

  constructor(opts: AnthropicOptions) {
    this.model = opts.model;
    // Without an explicit key the SDK reads ANTHROPIC_API_KEY (or an `ant auth login` profile).
    this.client = new Anthropic({
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
    });
  }

  async generate<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    let message;
    const format = betaZodOutputFormat(req.schema);
    req.signal?.throwIfAborted();
    req.beforeRequest?.();
    try {
      message = await this.client.beta.messages
        .stream({
          model: this.model,
          max_tokens: req.maxOutputTokens ?? 64000,
          // A refusal is final for a review. Keep the previous behavior for the other bots.
          ...(req.schemaName === "code_review" ? {} : {
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default" as const,
          }),
          output_config: { effort: req.effort, format },
          system: req.system,
          messages: [{ role: "user", content: req.prompt }],
        }, { signal: req.signal, maxRetries: req.maxRetries })
        .finalMessage();
    } catch (e) {
      req.signal?.throwIfAborted();
      throw toAiError(e);
    }
    req.signal?.throwIfAborted();

    if (message.stop_reason === "refusal") {
      throw new AiError(`The model declined (category: ${message.stop_details?.category ?? "unknown"})`, "refused", false);
    }
    if (message.stop_reason === "max_tokens") {
      throw new AiError("The reply hit the output limit; the input may be too large for one pass", "truncated", false);
    }
    if (!message.parsed_output) {
      // Not retryable: structured outputs constrain the reply, so a mismatch won't fix itself.
      throw new AiError("The reply did not match the expected format", "invalid_output", false);
    }
    return {
      data: message.parsed_output as T,
      model: message.model,
      effectiveEffort: message.usage.iterations?.some((i) => i.type === "fallback_message") ? null : req.effort,
      usage: { input: message.usage.input_tokens, output: message.usage.output_tokens },
    };
  }
}

function toAiError(e: unknown): unknown {
  if (e instanceof Anthropic.APIConnectionError) return new AiError("Anthropic API unreachable", "api", true);
  if (e instanceof Anthropic.APIError) return AiError.fromApi("Anthropic", e);
  // finalMessage reports an early EOF without a typed connection error.
  if (e instanceof Anthropic.AnthropicError && /^(stream|request) ended without /.test(e.message)) {
    return new AiError("Anthropic stream ended early", "api", true);
  }
  return e;
}
