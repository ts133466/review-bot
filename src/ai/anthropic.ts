/** Claude, through the official Anthropic SDK. */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { AiError, isQuotaError, retryAfterMs, type AiProvider, type StructuredRequest, type StructuredResult } from "./types.js";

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
    try {
      // Streaming avoids HTTP timeouts on long replies; finalMessage() collects the whole reply.
      message = await this.client.beta.messages
        .stream({
          model: this.model,
          max_tokens: req.maxOutputTokens ?? 64000,
          // If the model declines for policy reasons, the API retries on a server-chosen fallback model.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          output_config: { effort: req.effort, format: betaZodOutputFormat(req.schema) },
          system: req.system,
          messages: [{ role: "user", content: req.prompt }],
        })
        .finalMessage();
    } catch (e) {
      throw toAiError(e);
    }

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
      usage: { input: message.usage.input_tokens, output: message.usage.output_tokens },
    };
  }
}

function toAiError(e: unknown): unknown {
  if (e instanceof Anthropic.APIConnectionError) return new AiError(`Anthropic API unreachable: ${e.message}`, "api", true);
  if (e instanceof Anthropic.APIError) {
    if (isQuotaError(e.status, e.message)) {
      return new AiError(`Anthropic quota or rate limit reached (${e.status}): ${e.message}`, "quota", true, e.status, retryAfterMs(e.headers));
    }
    const retryable = e instanceof Anthropic.InternalServerError || (e.status ?? 0) >= 500;
    return new AiError(`Anthropic API error ${e.status}: ${e.message}`, "api", retryable, e.status);
  }
  return e;
}
