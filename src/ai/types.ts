/**
 * The only AI interface the bots use. Every provider (Claude, OpenAI, Grok, Gemini, a local
 * model...) is an adapter behind it, so bots never import a vendor SDK.
 */
import type { z } from "zod";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
/** How hard the model should think. Each adapter maps it to its provider's setting, or ignores it. */
export type Effort = (typeof EFFORTS)[number];

export interface StructuredRequest<T> {
  system: string;
  prompt: string;
  /** The reply must match this schema; adapters enforce it natively or by validating and asking again. */
  schema: z.ZodType<T>;
  /** Short identifier for the schema (letters, digits, underscores), e.g. "code_review". */
  schemaName: string;
  effort: Effort;
  /** Upper bound per completion, including reasoning tokens where supported. */
  maxOutputTokens?: number;
  /** Covers the entire attempt, including streaming, option changes and output correction. */
  signal?: AbortSignal;
  /** Overrides the SDK's retry policy for this request only. */
  maxRetries?: number;
  /** Called immediately before each SDK request. Throw to stop without sending it. */
  beforeRequest?: () => void;
}

export interface StructuredResult<T> {
  data: T;
  /** The model that actually answered (may differ from the requested one, e.g. after a fallback). */
  model: string;
  /** Effort sent on the successful call, or null if the provider chose its own. */
  effectiveEffort?: Effort | null;
  usage: { input: number; output: number };
}

export interface AiProvider {
  /** Preset name, e.g. "anthropic", "openai", "xai". */
  readonly provider: string;
  readonly model: string;
  generate<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>>;
}

export type AiErrorKind = "refused" | "truncated" | "invalid_output" | "api" | "config";

/** The one error type adapters throw, so callers don't need to know any vendor's error classes. */
export class AiError extends Error {
  constructor(
    message: string,
    readonly kind: AiErrorKind,
    /** Worth trying again later (rate limit, server error, network, a malformed reply). */
    readonly retryable: boolean,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "AiError";
  }

  /** Both SDKs can send an error event inside a successful HTTP stream, without a status. */
  static fromApi(provider: string, error: { status?: number; type?: string | null; headers?: Headers }): AiError {
    const { status, type, headers } = error;
    const retryable = status === undefined
      ? ["api_error", "overloaded_error", "server_error", "rate_limit_error", "timeout_error"].includes(type ?? "")
      : status === 408 || status === 429 || (status >= 500 && status < 600);
    const message = status === undefined ? `${provider} stream error` : `${provider} API error ${status}`;
    return new AiError(message, "api", retryable, status, retryAfter(headers?.get("retry-after")));
  }
}

/** Retry-After is either a number of seconds or an HTTP date. */
function retryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const ms = Math.ceil(Number(value) * 1000);
    return Number.isSafeInteger(ms) ? ms : undefined;
  }
  if (!/^[A-Za-z]/.test(value)) return undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}
