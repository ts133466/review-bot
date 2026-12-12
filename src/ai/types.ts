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
  /** Upper bound for the reply. Adapters that can't set one rely on the provider's default. */
  maxOutputTokens?: number;
}

export interface StructuredResult<T> {
  data: T;
  /** The model that actually answered (may differ from the requested one, e.g. after a fallback). */
  model: string;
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
  ) {
    super(message);
    this.name = "AiError";
  }
}
