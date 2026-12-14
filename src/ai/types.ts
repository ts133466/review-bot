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
 * "quota": rate limit (retryable) or credit/quota used up (not retryable); either way a fallback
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

/** Credit or quota used up: waiting a few minutes won't help, someone has to top up or raise a limit. */
// Not "exceeded your current quota": OpenAI says it for an empty balance, but Gemini says it for an
// ordinary per-minute rate limit too. OpenAI's empty balance is recognised by its insufficient_quota code.
const EXHAUSTED_MESSAGE = /credit balance|insufficient[ _-]?(credit|credits|balance|funds|quota)|out of credits|payment required/i;
/** Temporary throttling reported with a status other than 429. */
const RATE_LIMIT_MESSAGE = /rate[ _-]?limit(ed)?\b|too many requests|resource[ _-]?exhausted/i;

/**
 * Classifies quota errors. "rate_limit": throttled for now, worth retrying later. "exhausted":
 * credit or quota used up, so retrying the same provider won't help (a fallback provider still can).
 * Matches specific phrases only, so a misconfigured key or disabled API that merely mentions
 * billing still surfaces as an ordinary error. When unsure, a 429 counts as a rate limit: retrying
 * a used-up account costs a couple of failed requests, while giving up on a rate limit loses the review.
 * `code` is the provider's error code, if any (OpenAI: "insufficient_quota" for an empty balance).
 */
export function quotaKind(status: number | undefined, message: string, code?: string | null): "rate_limit" | "exhausted" | null {
  message = code ? `${message} ${code}` : message;
  if (status === 402) return "exhausted";
  // OpenAI reports an empty balance as 429 insufficient_quota.
  if (status === 429) return EXHAUSTED_MESSAGE.test(message) ? "exhausted" : "rate_limit";
  if (status === 400 || status === 403) {
    if (EXHAUSTED_MESSAGE.test(message)) return "exhausted";
    if (RATE_LIMIT_MESSAGE.test(message)) return "rate_limit";
  }
  return null;
}

/** An AiError for a quota error, or null if it isn't one. */
export function quotaError(provider: string, status: number | undefined, message: string, headers: unknown, code?: string | null): AiError | null {
  const kind = quotaKind(status, message, code);
  if (!kind) return null;
  return kind === "rate_limit"
    ? new AiError(`${provider} rate limit reached (${status}): ${message}`, "quota", true, status, retryAfterMs(headers))
    : new AiError(`${provider} is out of credit or quota (${status}): ${message}`, "quota", false, status);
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
