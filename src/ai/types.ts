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
  /** The provider that answered. Set by FallbackProvider; adapters may leave it out. */
  provider?: string;
  /** Providers tried before the one that answered, with why they were passed over (e.g. "anthropic/claude-opus-5-5: quota reached"). */
  fallbacks?: string[];
}

export interface AiProvider {
  /** Preset name, e.g. "anthropic", "openai", "xai". */
  readonly provider: string;
  readonly model: string;
  generate<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>>;
}

/**
 * "quota": rate limit, usage quota or credit exhausted (HTTP 429/402 and the like). A fallback
 * provider can take over. "api": any other API or network failure.
 */
export type AiErrorKind = "refused" | "truncated" | "invalid_output" | "api" | "quota" | "config";

/** The one error type adapters throw, so callers don't need to know any vendor's error classes. */
export class AiError extends Error {
  constructor(
    message: string,
    readonly kind: AiErrorKind,
    /** Worth trying again later (rate limit, server error, network, a malformed reply). */
    readonly retryable: boolean,
    readonly status?: number,
    /** How long the provider asked us to wait (Retry-After), when it said. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "AiError";
  }
}

const QUOTA_MESSAGE = /quota|rate[ _-]?limit|too many requests|insufficient[ _-]?(credit|balance|funds)|credit balance|billing|resource[ _-]?exhausted|exceeded your/i;

/** True for errors that mean "this provider won't serve us for a while": rate limits, quotas, credit. */
export function isQuotaError(status: number | undefined, message: string): boolean {
  if (status === 429 || status === 402) return true;
  // Some providers report an exhausted balance or quota as 400 or 403 with an explanatory message.
  return (status === 400 || status === 403) && QUOTA_MESSAGE.test(message);
}

/** Reads a Retry-After header (seconds or an HTTP date) from an SDK error's headers, in milliseconds. */
export function retryAfterMs(headers: unknown, now = Date.now()): number | undefined {
  let raw: string | null | undefined;
  if (headers && typeof (headers as Headers).get === "function") raw = (headers as Headers).get("retry-after");
  else if (headers && typeof headers === "object") raw = (headers as Record<string, string | undefined>)["retry-after"];
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
