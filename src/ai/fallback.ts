/**
 * Tries a chain of providers in order: when one has reached its quota or rate limit (or is down),
 * the next one answers instead.
 *
 * A provider that reported a quota or rate limit is skipped for a while (its Retry-After, or the
 * cooldown), so later requests go straight to a provider that works instead of failing first.
 * The cooldown state is shared: if review hits Anthropic's quota, e2e analysis skips Anthropic too.
 * When every provider is cooling down, the one that recovers soonest is tried anyway.
 */
import { AiError, type AiProvider, type StructuredRequest, type StructuredResult } from "./types.js";

/** Why a provider is being skipped: throttled for now, or out of credit until someone tops it up. */
export type CooldownReason = "rate_limit" | "exhausted";

/** When each provider (by key) may be used again, and why. Shared between every FallbackProvider of one bot. */
export class Cooldowns {
  private until = new Map<string, { at: number; reason: CooldownReason }>();

  constructor(private now: () => number = Date.now) {}

  set(key: string, ms: number, reason: CooldownReason = "rate_limit"): void {
    const prev = this.until.get(key);
    const at = this.now() + ms;
    // Keep the later end; the latest report says why.
    this.until.set(key, { at: Math.max(prev?.at ?? 0, at), reason });
  }

  /** Milliseconds left, 0 when usable. */
  left(key: string): number {
    return Math.max(0, (this.until.get(key)?.at ?? 0) - this.now());
  }

  /** Why the provider is cooling down, or undefined when it isn't. */
  reason(key: string): CooldownReason | undefined {
    return this.left(key) > 0 ? this.until.get(key)?.reason : undefined;
  }
}

export interface ChainMember {
  provider: AiProvider;
  /** Identifies the account/endpoint/model for cooldowns; members with the same key share one. */
  key: string;
}

export interface FallbackOptions {
  cooldowns: Cooldowns;
  /** How long to skip a provider after a quota error that didn't say when to retry. */
  cooldownMs: number;
  /** Called each time a provider is passed over. */
  onFallback?: (message: string) => void;
}

/** Errors that another provider can get around: quota, rate limits, used-up credit, and outages. Not refusals or bad replies. */
export function shouldFallBack(e: unknown): e is AiError {
  return e instanceof AiError && (e.kind === "quota" || (e.kind === "api" && e.retryable));
}

export class FallbackProvider implements AiProvider {
  constructor(
    private chain: ChainMember[],
    private opts: FallbackOptions,
  ) {
    if (chain.length === 0) throw new Error("FallbackProvider needs at least one provider");
  }

  /** The primary provider, for logs. The provider that actually answered is in the result. */
  get provider(): string {
    return this.chain[0]!.provider.provider;
  }
  get model(): string {
    return this.chain[0]!.provider.model;
  }
  /** Every provider in order, e.g. ["anthropic/claude-opus-5-5", "openai/gpt-5"]. */
  get members(): string[] {
    return this.chain.map((m) => label(m.provider));
  }

  async generate<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const { cooldowns } = this.opts;
    const ready = this.chain.filter((m) => cooldowns.left(m.key) === 0);
    // All cooling down: rather than fail outright, try the one that should recover first.
    const order = ready.length ? ready : [...this.chain].sort((a, b) => cooldowns.left(a.key) - cooldowns.left(b.key)).slice(0, 1);
    // Why each provider ahead of the one that answered didn't, for the comment footer and logs.
    const why = new Map<ChainMember, string>();
    for (const m of this.chain) {
      if (order.includes(m)) continue;
      const earlier = cooldowns.reason(m.key) === "exhausted" ? "out of credit or quota earlier" : "quota reached earlier";
      why.set(m, `${earlier}, skipped for ${Math.ceil(cooldowns.left(m.key) / 60_000)} more min`);
    }

    let last: AiError | undefined;
    for (const [i, m] of order.entries()) {
      try {
        const res = await m.provider.generate(req);
        const fallbacks = this.chain.slice(0, this.chain.indexOf(m)).map((p) => `${label(p.provider)}: ${why.get(p) ?? "skipped"}`);
        return { ...res, provider: res.provider ?? m.provider.provider, ...(fallbacks.length ? { fallbacks } : {}) };
      } catch (e) {
        if (!shouldFallBack(e)) throw e;
        last = e;
        if (e.kind === "quota") cooldowns.set(m.key, e.retryAfterMs ?? this.opts.cooldownMs, e.retryable ? "rate_limit" : "exhausted");
        why.set(m, e.kind !== "quota" ? "unavailable" : e.retryable ? "quota reached" : "out of credit or quota");
        const next = order[i + 1];
        this.opts.onFallback?.(`${label(m.provider)} ${why.get(m)} (${e.message})` + (next ? `; trying ${label(next.provider)}` : "; no provider left"));
      }
    }
    const failures = order.map((m) => `${label(m.provider)}: ${why.get(m)}`);
    if (this.chain.length === 1) throw last!;
    // Retryable if any provider may recover by itself, so the job tries again later: one tried just now
    // that was rate-limited or down, or one skipped this time because it is waiting out a rate limit.
    // If they're all out of credit, retrying only repeats the failure: give up and say so on the MR.
    const retryable =
      order.some((m) => why.get(m) !== "out of credit or quota") ||
      this.chain.some((m) => !order.includes(m) && cooldowns.reason(m.key) === "rate_limit");
    throw new AiError(`Every AI provider failed: ${failures.join("; ")}. Last error: ${last!.message}`, last!.kind, retryable, last!.status, last!.retryAfterMs);
  }
}

function label(p: AiProvider): string {
  return `${p.provider}/${p.model}`;
}
