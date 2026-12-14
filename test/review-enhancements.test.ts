import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AiError,
  Cooldowns,
  createAiClients,
  FallbackProvider,
  quotaKind,
  parseFallbacks,
  resolveSpecs,
  retryAfterMs,
  type AiProvider,
  type StructuredRequest,
} from "../src/ai/index.js";
import { assessComplexity, chooseEffort, type Complexity } from "../src/bots/review/complexity.js";
import { parseFileDiff, selectDiffs, type ParsedFileDiff } from "../src/bots/review/diff.js";
import { buildUserPrompt } from "../src/bots/review/llm.js";
import { postReview } from "../src/bots/review/post.js";
import { compileRules, touchedRules } from "../src/bots/review/rules.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import type { GitLabClient, MergeRequest, MrDiff } from "../src/gitlab/client.js";
import { loadRepoConfig, type ReviewRule } from "../src/repoConfig.js";

// ---------- Provider fallback ----------

const req: StructuredRequest<{ ok: boolean }> = { system: "s", prompt: "p", schema: z.object({ ok: z.boolean() }), schemaName: "t", effort: "high" };

/** A provider that plays back a script: an error to throw, or "ok" to answer. */
function fake(provider: string, model: string, script: (AiError | "ok")[]): AiProvider & { calls: number } {
  return {
    provider,
    model,
    calls: 0,
    async generate<T>() {
      this.calls++;
      const next = script.shift() ?? "ok";
      if (next !== "ok") throw next;
      return { data: { ok: true } as T, model, usage: { input: 1, output: 1 } };
    },
  };
}
const quota = (retryAfter?: number) => new AiError("429 rate limit", "quota", true, 429, retryAfter);

describe("FallbackProvider", () => {
  const setup = (a: (AiError | "ok")[], b: (AiError | "ok")[], cooldownMs = 60_000) => {
    let now = 1_000_000;
    const cooldowns = new Cooldowns(() => now);
    const p1 = fake("anthropic", "claude-opus-5-5", a);
    const p2 = fake("openai", "gpt-5", b);
    const warnings: string[] = [];
    const fp = new FallbackProvider(
      [
        { provider: p1, key: "a" },
        { provider: p2, key: "b" },
      ],
      { cooldowns, cooldownMs, onFallback: (m) => warnings.push(m) },
    );
    return { fp, p1, p2, warnings, advance: (ms: number) => (now += ms) };
  };

  it("answers from the primary when it works", async () => {
    const { fp, p2 } = setup(["ok"], []);
    const res = await fp.generate(req);
    expect(res).toMatchObject({ model: "claude-opus-5-5", provider: "anthropic" });
    expect(res.fallbacks).toBeUndefined();
    expect(p2.calls).toBe(0);
  });

  it("switches to the next provider on a quota error, then skips the exhausted one during its cooldown", async () => {
    const { fp, p1, p2, warnings, advance } = setup([quota()], ["ok", "ok", "ok"]);
    const first = await fp.generate(req);
    expect(first).toMatchObject({ provider: "openai", model: "gpt-5", fallbacks: ["anthropic/claude-opus-5-5: quota reached"] });
    expect(warnings[0]).toContain("trying openai/gpt-5");

    const second = await fp.generate(req);
    expect(p1.calls).toBe(1); // not asked again while cooling down
    expect(second.fallbacks?.[0]).toMatch(/quota reached earlier, skipped for 1 more min/);

    advance(61_000);
    await fp.generate(req);
    expect(p1.calls).toBe(2); // tried again once the cooldown is over
    expect(p2.calls).toBe(2);
  });

  it("uses the provider's Retry-After for the cooldown", async () => {
    const { fp, p1, advance } = setup([quota(5_000)], ["ok", "ok"], 600_000);
    await fp.generate(req);
    advance(6_000);
    await fp.generate(req);
    expect(p1.calls).toBe(2);
  });

  it("falls back on an outage without a cooldown", async () => {
    const { fp, p1 } = setup([new AiError("503", "api", true, 503), "ok"], ["ok"]);
    expect((await fp.generate(req)).fallbacks).toEqual(["anthropic/claude-opus-5-5: unavailable"]);
    await fp.generate(req);
    expect(p1.calls).toBe(2);
  });

  it("does not fall back on refusals, bad replies or bad keys", async () => {
    for (const e of [new AiError("no", "refused", false), new AiError("bad", "invalid_output", false), new AiError("401", "api", false, 401)]) {
      const { fp, p2 } = setup([e], ["ok"]);
      await expect(fp.generate(req)).rejects.toBe(e);
      expect(p2.calls).toBe(0);
    }
  });

  it("falls back when credit is used up, and gives up without retrying when every provider is out", async () => {
    const broke = () => new AiError("402", "quota", false, 402);
    const { fp } = setup([broke()], ["ok"]);
    expect((await fp.generate(req)).fallbacks).toEqual(["anthropic/claude-opus-5-5: out of credit or quota"]);

    const both = setup([broke()], [broke()]);
    const err = await both.fp.generate(req).catch((e) => e);
    expect(err).toMatchObject({ kind: "quota", retryable: false });
    expect(err.message).toContain("out of credit or quota; openai/gpt-5: out of credit or quota");

    // One of them only rate-limited: worth retrying the job later.
    const mixed = setup([broke()], [quota()]);
    expect(await mixed.fp.generate(req).catch((e) => e)).toMatchObject({ retryable: true });
  });

  it("keeps the job retryable when a provider skipped for a rate limit will be back soon", async () => {
    const broke = () => new AiError("402", "quota", false, 402);
    // A is rate-limited, so the next request tries only B, which is out of credit.
    const { fp, p1 } = setup([quota(30_000)], ["ok", broke()]);
    await fp.generate(req);
    const err = await fp.generate(req).catch((e) => e);
    expect(p1.calls).toBe(1); // A was skipped, not tried
    expect(err).toMatchObject({ kind: "quota", retryable: true });

    // A is out of credit instead: nothing will recover by itself.
    const out = setup([broke()], ["ok", broke()]);
    await out.fp.generate(req);
    const err2 = await out.fp.generate(req).catch((e) => e);
    expect(err2).toMatchObject({ retryable: false });
    expect(err2.message).not.toContain("quota reached earlier");
  });

  it("says why a skipped provider is cooling down", async () => {
    const { fp } = setup([new AiError("402", "quota", false, 402)], ["ok", "ok"]);
    await fp.generate(req);
    expect((await fp.generate(req)).fallbacks?.[0]).toMatch(/^anthropic\/claude-opus-5-5: out of credit or quota earlier, skipped for \d+ more min$/);
  });

  it("reports a retryable error naming every provider when all fail", async () => {
    const { fp } = setup([quota()], [quota()]);
    const err = await fp.generate(req).catch((e) => e);
    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ kind: "quota", retryable: true });
    expect(err.message).toContain("anthropic/claude-opus-5-5: quota reached; openai/gpt-5: quota reached");
  });

  it("when every provider is cooling down, tries the one that recovers first", async () => {
    const { fp, p1, p2 } = setup([quota(120_000)], [quota(30_000), "ok"]);
    await fp.generate(req).catch(() => {});
    const res = await fp.generate(req);
    expect(res.provider).toBe("openai");
    expect(p1.calls).toBe(1);
    expect(p2.calls).toBe(2);
  });
});

describe("quota detection", () => {
  it("tells passing rate limits from used-up credit", () => {
    expect(quotaKind(429, "Rate limit reached for requests")).toBe("rate_limit");
    // OpenAI's empty balance: told apart by its error code, not the wording...
    expect(quotaKind(429, "You exceeded your current quota, please check your plan and billing details.", "insufficient_quota")).toBe("exhausted");
    // ...because Gemini uses the same wording for an ordinary per-minute rate limit.
    expect(
      quotaKind(429, "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits."),
    ).toBe("rate_limit");
    expect(quotaKind(429, "Too many requests", "rate_limit_exceeded")).toBe("rate_limit");
    expect(quotaKind(402, "")).toBe("exhausted");
    expect(quotaKind(400, "Your credit balance is too low to access the Anthropic API")).toBe("exhausted");
    expect(quotaKind(403, "RESOURCE_EXHAUSTED")).toBe("rate_limit");
  });

  it("doesn't mistake configuration errors that mention billing or quota for quota errors", () => {
    expect(quotaKind(403, "This API method requires billing to be enabled. Please enable billing on project #123")).toBeNull();
    expect(quotaKind(403, "Quota project not set for this API key")).toBeNull();
    expect(quotaKind(400, "Invalid schema")).toBeNull();
    expect(quotaKind(500, "insufficient credits")).toBeNull();
  });

  it("reads Retry-After as seconds or a date", () => {
    expect(retryAfterMs(new Headers({ "retry-after": "30" }))).toBe(30_000);
    expect(retryAfterMs({ "retry-after": "2" })).toBe(2_000);
    expect(retryAfterMs(new Headers({ "retry-after": new Date(10_000).toUTCString() }), 4_000)).toBe(6_000);
    expect(retryAfterMs(undefined)).toBeUndefined();
  });
});

describe("fallback settings", () => {
  it("parses provider:model lists, keeping colons in model names", () => {
    expect(parseFallbacks("openai:gpt-5, ollama:qwen2.5-coder:32b ,anthropic")).toEqual([
      { provider: "openai", model: "gpt-5" },
      { provider: "ollama", model: "qwen2.5-coder:32b" },
      { provider: "anthropic" },
    ]);
    expect(parseFallbacks("none")).toEqual([]);
    expect(parseFallbacks(undefined)).toEqual([]);
  });

  it("resolves keys and addresses for each fallback", () => {
    const s = resolveSpecs(
      { AI_PROVIDER: "anthropic", AI_FALLBACK: "openai:gpt-5,anthropic:claude-sonnet-5-5,gemini:gemini-2.5-pro" },
      { ANTHROPIC_API_KEY: "ak", OPENAI_API_KEY: "ok", GEMINI_API_KEY: "gk" },
    );
    expect(s.review.fallbacks).toEqual([
      expect.objectContaining({ provider: "openai", model: "gpt-5", apiKey: "ok", reasoningEffort: true }),
      expect.objectContaining({ provider: "anthropic", model: "claude-sonnet-5-5", apiKey: "ak" }),
      expect.objectContaining({ provider: "gemini", model: "gemini-2.5-pro", apiKey: "gk", baseURL: expect.stringContaining("googleapis") }),
    ]);
    expect(s.changelog.fallbacks).toHaveLength(3);
  });

  it("lets a task override or turn off the fallback", () => {
    const s = resolveSpecs(
      { AI_PROVIDER: "anthropic", AI_FALLBACK: "openai:gpt-5", REVIEW_FALLBACK: "xai:grok-4", CHANGELOG_FALLBACK: "none" },
      { OPENAI_API_KEY: "ok", XAI_API_KEY: "xk" },
    );
    expect(s.review.fallbacks).toEqual([expect.objectContaining({ provider: "xai", model: "grok-4" })]);
    expect(s.e2e.fallbacks).toEqual([expect.objectContaining({ provider: "openai" })]);
    expect(s.changelog.fallbacks).toBeUndefined();
  });

  it("reuses the task's own key and address for a fallback on the same provider", () => {
    const s = resolveSpecs(
      { AI_PROVIDER: "openai-compatible", AI_MODEL: "big", AI_BASE_URL: "http://vllm:8000/v1", AI_API_KEY: "k", AI_FALLBACK: "openai-compatible:small" },
      {},
    );
    expect(s.review.fallbacks).toEqual([expect.objectContaining({ model: "small", baseURL: "http://vllm:8000/v1", apiKey: "k" })]);
  });

  it("explains what is missing", () => {
    expect(() => resolveSpecs({ AI_PROVIDER: "anthropic", AI_FALLBACK: "openai:gpt-5" }, {})).toThrow("AI_FALLBACK uses OpenAI (ChatGPT models): set OPENAI_API_KEY");
    expect(() => resolveSpecs({ AI_PROVIDER: "anthropic", AI_FALLBACK: "openai" }, { OPENAI_API_KEY: "k" })).toThrow("give a model for openai, e.g. openai:gpt-5");
    expect(() => resolveSpecs({ AI_PROVIDER: "anthropic", REVIEW_FALLBACK: "chatgpt:x" }, {})).toThrow('REVIEW_FALLBACK: unknown provider "chatgpt"');
    expect(() => resolveSpecs({ AI_PROVIDER: "anthropic", AI_FALLBACK: "anthropic" }, {})).toThrow("already the review task's main model");
    expect(() => resolveSpecs({ AI_PROVIDER: "anthropic", AI_FALLBACK: "openai-compatible:m" }, {})).toThrow("openai-compatible needs an address");
  });

  it("builds fallback chains that share one cooldown record", () => {
    const ai = createAiClients(
      { AI_PROVIDER: "anthropic", AI_FALLBACK: "openai:gpt-5", CHANGELOG_MODEL: "claude-haiku-5-5" },
      { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" },
    );
    expect(ai.review).toBeInstanceOf(FallbackProvider);
    expect(ai.review).toBe(ai.e2e);
    expect((ai.review as FallbackProvider).members).toEqual(["anthropic/claude-opus-5-5", "openai/gpt-5"]);
    expect((ai.changelog as FallbackProvider).members).toEqual(["anthropic/claude-haiku-5-5", "openai/gpt-5"]);
  });
});

// ---------- Project rules, complexity and effort ----------

const rule = (r: Partial<ReviewRule> & Pick<ReviewRule, "name" | "paths">): ReviewRule => ({ importance: "normal", instructions: "", ...r });
const RULES: ReviewRule[] = [
  rule({ name: "Payments", paths: ["src/payments/**"], importance: "critical", instructions: "Amounts are integer cents.", min_severity: "nit" }),
  rule({ name: "Generated", paths: ["src/gen/**"], importance: "low", min_severity: "major" }),
  rule({ name: "Backend", paths: ["src/**"], importance: "high" }),
];

function diffOf(path: string, added: number, removed = 0): MrDiff {
  const lines = [`@@ -1,${removed} +1,${added} @@`, ...Array.from({ length: removed }, (_, i) => `-old ${i}`), ...Array.from({ length: added }, (_, i) => `+new ${i}`)];
  return { old_path: path, new_path: path, new_file: false, renamed_file: false, deleted_file: false, diff: lines.join("\n") + "\n" };
}
const parsed = (path: string, added: number, removed = 0): ParsedFileDiff => parseFileDiff(diffOf(path, added, removed));

describe("project rules", () => {
  const rules = compileRules(RULES);

  it("gives each file its most important rule's importance and threshold", () => {
    expect(rules.forPath("src/payments/charge.ts")).toMatchObject({ importance: "critical", minSeverity: "nit" });
    expect(rules.forPath("src/payments/charge.ts").rules.map((r) => r.name)).toEqual(["Payments", "Backend"]);
    expect(rules.forPath("src/gen/client.ts")).toMatchObject({ importance: "high", minSeverity: "major" });
    expect(rules.forPath("README.md")).toEqual({ importance: "normal", rules: [], minSeverity: undefined });
  });

  it("lets critical files claim the size budget first", () => {
    const diffs = [diffOf("README.md", 40), diffOf("src/payments/charge.ts", 40), diffOf("lib/util.ts", 40)];
    const budget = parseFileDiff(diffs[1]!).annotated.length + 10;
    const { files, skipped } = selectDiffs(diffs, [], budget, rules.priority);
    expect(files.map((f) => f.newPath)).toEqual(["src/payments/charge.ts"]);
    expect(skipped.map((s) => s.path)).toEqual(["README.md", "lib/util.ts"]);
  });

  it("puts touched rules and file importance in the prompt", () => {
    const files = [parsed("src/payments/charge.ts", 3), parsed("README.md", 1)];
    const touched = touchedRules(RULES, rules, files.map((f) => f.newPath));
    expect(touched.map((t) => t.rule.name)).toEqual(["Payments", "Backend"]);
    const mr = { title: "t", description: "", source_branch: "a", target_branch: "main" } as MergeRequest;
    const prompt = buildUserPrompt(mr, files, "", { compiled: rules, touched });
    expect(prompt).toContain("<project_rules>");
    expect(prompt).toContain("## Payments (importance: critical; covers src/payments/**; in this MR: 1 file)\nAmounts are integer cents.");
    expect(prompt).not.toContain("Generated");
    expect(prompt).toContain('<file path="src/payments/charge.ts" status="modified" importance="critical" rules="Payments, Backend">');
    expect(prompt).toContain('<file path="README.md" status="modified">');
    expect(buildUserPrompt(mr, files, "")).not.toContain("project_rules");
  });

  it("reads rules from .gitlab-bot.yml", async () => {
    const yml = `review:
  effort: auto
  rules:
    - name: Payments
      paths: ["src/payments/**"]
      importance: critical
      instructions: Amounts are integer cents.
    - name: Docs
      paths: ["docs/**"]
`;
    const gitlab = { getRawFile: async () => yml } as unknown as GitLabClient;
    const { config, warning } = await loadRepoConfig(gitlab, 1, "main");
    expect(warning).toBeUndefined();
    expect(config.review.effort).toBe("auto");
    expect(config.review.rules).toEqual([
      { name: "Payments", paths: ["src/payments/**"], importance: "critical", instructions: "Amounts are integer cents." },
      { name: "Docs", paths: ["docs/**"], importance: "normal", instructions: "" },
    ]);
  });

  it("drops only the invalid rules, keeping the rest of .gitlab-bot.yml", async () => {
    const yml = `review:
  instructions: Money is in cents.
  ignore: ["docs/**"]
  rules:
    - name: Payments
      paths: ["src/payments/**"]
      importance: critical
    - name: Broken
      importance: urgent
`;
    const gitlab = { getRawFile: async () => yml } as unknown as GitLabClient;
    const { config, warning } = await loadRepoConfig(gitlab, 1, "main");
    expect(config.review.instructions).toBe("Money is in cents.");
    expect(config.review.ignore).toEqual(["docs/**"]);
    expect(config.review.rules.map((r) => r.name)).toEqual(["Payments"]);
    expect(warning).toMatch(/skipped invalid review rules: rule 2 "Broken" \(.*(paths|importance)/);

    const notList = { getRawFile: async () => "review:\n  instructions: keep me\n  rules: payments\n" } as unknown as GitLabClient;
    const res = await loadRepoConfig(notList, 1, "main");
    expect(res.config.review.instructions).toBe("keep me");
    expect(res.warning).toContain("review.rules must be a list");
  });
});

describe("complexity and effort", () => {
  const none = compileRules([]);
  const rules = compileRules(RULES);

  it("rates a one-line change as trivial and a big spread-out change as very large", () => {
    expect(assessComplexity([parsed("README.md", 1)], none).level).toBe("trivial");
    const big = Array.from({ length: 25 }, (_, i) => parsed(`pkg${i % 5}/mod${i}/file${i}.ts`, 80));
    const c = assessComplexity(big, none);
    expect(c.level).toBe("very large");
    expect(c.stats).toMatchObject({ files: 25, added: 2000, areas: 25 });
    expect(c.reasons).toContain("spans 25 areas");
  });

  it("weighs critical code and sensitive paths, and discounts low-stakes changes", () => {
    const small = assessComplexity([parsed("src/payments/charge.ts", 2)], rules);
    expect(small.level).toBe("large"); // a small change to critical code still gets a careful look
    expect(small.reasons).toContain("touches critical code: Payments");
    expect(assessComplexity([parsed("db/migrations/001.sql", 20)], none).reasons[0]).toMatch(/sensitive paths \(001\.sql\)/);
    const docs = assessComplexity([parsed("docs/a.md", 30), parsed("docs/b.md", 30), parsed("test/x.test.ts", 30)], none);
    expect(docs.reasons).toContain("only tests or docs");
    expect(docs.level).toBe("small");
  });

  it("never gives a small change to a sensitive path less than the old default effort (high)", () => {
    const bounds = { bot: "auto", min: "low", max: "xhigh" } as const;
    for (const path of ["src/auth.ts", "db/migrations/0042_add_index.sql", ".gitlab-ci.yml", "src/security/token.ts"]) {
      const c = assessComplexity([parsed(path, 5, 5)], none);
      expect(c.level).toBe("medium");
      expect(chooseEffort(c, bounds).effort).toBe("high");
    }
    expect(chooseEffort(assessComplexity([parsed("src/util.ts", 5, 5)], none), bounds).effort).toBe("low");
  });

  it("maps complexity to effort within the bounds, and respects fixed settings", () => {
    const at = (level: Complexity["level"]) => ({ level, score: 0, stats: { files: 1, added: 1, removed: 0, areas: 1 }, reasons: [] });
    const bounds = { min: "low", max: "xhigh" } as const;
    expect(chooseEffort(at("trivial"), { bot: "auto", ...bounds })).toEqual({ effort: "low", source: "auto" });
    expect(chooseEffort(at("medium"), { bot: "auto", ...bounds })).toEqual({ effort: "high", source: "auto" });
    expect(chooseEffort(at("very large"), { bot: "auto", ...bounds })).toEqual({ effort: "xhigh", source: "auto" }); // capped
    expect(chooseEffort(at("trivial"), { bot: "auto", min: "medium", max: "max" }).effort).toBe("medium");
    // The operator's fixed level is used as is; a repository's is kept within bounds.
    expect(chooseEffort(at("trivial"), { bot: "max", ...bounds })).toEqual({ effort: "max", source: "REVIEW_EFFORT" });
    expect(chooseEffort(at("trivial"), { bot: "high", repo: "max", ...bounds })).toEqual({ effort: "xhigh", source: ".gitlab-bot.yml" });
    expect(chooseEffort(at("large"), { bot: "low", repo: "auto", ...bounds })).toEqual({ effort: "xhigh", source: "auto" });
  });

  it("defaults REVIEW_EFFORT to auto and checks the bounds", () => {
    const env = { GITLAB_URL: "https://g", GITLAB_TOKEN: "t", GITLAB_WEBHOOK_SECRET: "0123456789abcdef" };
    expect(loadConfig(env)).toMatchObject({ REVIEW_EFFORT: "auto", REVIEW_EFFORT_MIN: "low", REVIEW_EFFORT_MAX: "xhigh", AI_FALLBACK_COOLDOWN_SECONDS: 300 });
    expect(loadConfig({ ...env, REVIEW_EFFORT: "high" }).REVIEW_EFFORT).toBe("high");
    expect(() => loadConfig({ ...env, REVIEW_EFFORT_MIN: "max", REVIEW_EFFORT_MAX: "low" })).toThrow("REVIEW_EFFORT_MIN (max) is above REVIEW_EFFORT_MAX (low)");
  });
});

describe("posting with project rules", () => {
  it("uses each rule's min_severity and shows scope and fallback in the summary", async () => {
    const discussions: any[] = [];
    const notes: string[] = [];
    const gitlab = {
      createInlineDiscussion: async (_p: number, _m: number, body: string, pos: any) => void discussions.push({ body, pos }),
      listNotes: async () => [],
      createNote: async (_p: number, _m: number, body: string) => void notes.push(body),
    } as unknown as GitLabClient;
    const mr = { project_id: 1, iid: 2, sha: "a".repeat(40), diff_refs: { base_sha: "b", head_sha: "a", start_sha: "c" } } as MergeRequest;
    const files = [parsed("src/payments/charge.ts", 3), parsed("src/gen/client.ts", 3), parsed("lib/x.ts", 3)];
    const finding = (path: string, severity: "nit" | "minor") => ({ path, line: 1, severity, category: "bug" as const, title: `${severity} in ${path}`, body: "b", suggestion: null });

    const res = await postReview({
      gitlab,
      db: openDb(":memory:"),
      mr,
      botUsername: "bot",
      review: { summary: "S", risk: "low", findings: [finding("src/payments/charge.ts", "nit"), finding("src/gen/client.ts", "minor"), finding("lib/x.ts", "nit"), finding("lib/x.ts", "minor")] },
      files,
      skipped: [],
      minSeverity: "minor",
      rules: compileRules(RULES),
      maxComments: 20,
      model: "gpt-5",
      provider: "openai",
      fallbacks: ["anthropic/claude-opus-5-5: quota reached"],
      scope: "small: 9 changed lines in 3 files · effort **medium** (auto)",
    });
    // Payments allows nits; Generated wants major and up; elsewhere the repo's minor applies.
    expect(discussions.map((d) => d.body.match(/\*\*(\w+ in [^*]+)\*\*/)![1])).toEqual(["minor in lib/x.ts", "nit in src/payments/charge.ts"]);
    expect(res.posted).toBe(2);
    expect(notes[0]).toContain("**Scope:** small: 9 changed lines in 3 files · effort **medium** (auto)");
    expect(notes[0]).toContain("Model: openai/gpt-5 (fallback; anthropic/claude-opus-5-5: quota reached)");
  });
});
