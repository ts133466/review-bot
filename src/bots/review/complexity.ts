/**
 * Sizes up an MR to pick the review effort: a typo fix gets a quick look, a large change to the
 * payment code gets the most thorough one. Deterministic and free (no AI call), so the same MR
 * always gets the same effort and the reasons can be shown on the MR.
 */
import picomatch from "picomatch";
import { EFFORTS, type Effort } from "../../ai/index.js";
import type { ParsedFileDiff } from "./diff.js";
import type { CompiledRules } from "./rules.js";

export const LEVELS = ["trivial", "small", "medium", "large", "very large"] as const;
export type ComplexityLevel = (typeof LEVELS)[number];

/** Effort for each level, before REVIEW_EFFORT_MIN / REVIEW_EFFORT_MAX are applied. */
const LEVEL_EFFORT: Record<ComplexityLevel, Effort> = { trivial: "low", small: "medium", medium: "high", large: "xhigh", "very large": "max" };

/**
 * Paths where mistakes tend to be costly, in any repository. Touching one adds weight and keeps the
 * effort at least where it was before effort became automatic ("high"), even for a tiny change.
 */
export const SENSITIVE_PATHS = [
  "**/migrations/**",
  "**/migrate/**",
  "**/*.sql",
  "**/*auth*/**",
  "**/*auth*.*",
  "**/*security*/**",
  "**/*crypt*.*",
  "**/*permission*.*",
  "**/*secret*.*",
  "**/Dockerfile",
  "**/.gitlab-ci.yml",
  "**/*.tf",
];

/** Tests and docs: changes that only touch these are lower-stakes. */
const LOW_STAKES = ["**/*.md", "**/docs/**", "**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/*Test.*"];

const isSensitive = picomatch(SENSITIVE_PATHS, { dot: true, nocase: true });
const isLowStakes = picomatch(LOW_STAKES, { dot: true });

export interface Complexity {
  level: ComplexityLevel;
  score: number;
  stats: { files: number; added: number; removed: number; areas: number };
  /** Short human-readable reasons, e.g. "touches critical code: Payments". */
  reasons: string[];
}

export function assessComplexity(files: ParsedFileDiff[], rules: CompiledRules): Complexity {
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const changed = added + removed;
  // Top two directory levels, e.g. "src/payments": a rough count of the areas the MR spans.
  const areas = new Set(files.map((f) => f.newPath.split("/").slice(0, -1).slice(0, 2).join("/") || ".")).size;
  const reasons: string[] = [];
  let score = 0;

  score += changed <= 10 ? 0 : changed <= 50 ? 1 : changed <= 200 ? 2 : changed <= 600 ? 3 : changed <= 1500 ? 4 : 5;
  score += files.length <= 2 ? 0 : files.length <= 8 ? 1 : files.length <= 20 ? 2 : 3;
  if (areas >= 4) {
    score += 1;
    reasons.push(`spans ${areas} areas`);
  }

  const sensitive = files.filter((f) => isSensitive(f.newPath));
  if (sensitive.length) {
    score += 1;
    reasons.push(`touches sensitive paths (${sensitive.slice(0, 3).map((f) => f.newPath.split("/").pop()).join(", ")}${sensitive.length > 3 ? ", …" : ""})`);
  }

  const perFile = files.map((f) => rules.forPath(f.newPath));
  const named = (importance: string) => [...new Set(perFile.filter((r) => r.importance === importance).map((r) => r.rules[0]!.name))];
  const critical = named("critical");
  const high = named("high");
  if (critical.length) {
    score += 3;
    reasons.push(`touches critical code: ${critical.join(", ")}`);
  } else if (high.length) {
    score += 2;
    reasons.push(`touches high-importance code: ${high.join(", ")}`);
  }
  if (perFile.length && perFile.every((r) => r.importance === "low")) {
    score -= 2;
    reasons.push("only low-importance code");
  } else if (files.length && files.every((f) => isLowStakes(f.newPath))) {
    score -= 1;
    reasons.push("only tests or docs");
  }

  let level: ComplexityLevel = score <= 1 ? "trivial" : score <= 3 ? "small" : score <= 5 ? "medium" : score <= 7 ? "large" : "very large";
  // Small changes to critical or sensitive code still deserve a careful look; a small diff keeps it cheap anyway.
  if (critical.length) level = atLeast(level, "large");
  else if (high.length || sensitive.length) level = atLeast(level, "medium");

  return { level, score, stats: { files: files.length, added, removed, areas }, reasons };
}

function atLeast(level: ComplexityLevel, floor: ComplexityLevel): ComplexityLevel {
  return LEVELS.indexOf(level) >= LEVELS.indexOf(floor) ? level : floor;
}

export type EffortSetting = "auto" | Effort;

export interface EffortChoice {
  effort: Effort;
  /** Where it came from, for the summary: "auto", "REVIEW_EFFORT" or ".gitlab-bot.yml". */
  source: "auto" | "REVIEW_EFFORT" | ".gitlab-bot.yml";
}

/**
 * The repository's `review.effort` wins over the bot's REVIEW_EFFORT. Automatic and
 * repository-chosen levels stay within [min, max]; a fixed REVIEW_EFFORT is the operator's own
 * choice and is used as is.
 */
export function chooseEffort(
  complexity: Complexity,
  settings: { bot: EffortSetting; repo?: EffortSetting; min: Effort; max: Effort },
): EffortChoice {
  const clamp = (e: Effort): Effort => EFFORTS[Math.min(Math.max(EFFORTS.indexOf(e), EFFORTS.indexOf(settings.min)), EFFORTS.indexOf(settings.max))]!;
  const setting = settings.repo ?? settings.bot;
  if (setting === "auto") return { effort: clamp(LEVEL_EFFORT[complexity.level]), source: "auto" };
  if (settings.repo) return { effort: clamp(settings.repo as Effort), source: ".gitlab-bot.yml" };
  return { effort: setting, source: "REVIEW_EFFORT" };
}

/** "medium: 312 lines in 8 files; touches critical code: Payments". */
export function describeComplexity(c: Complexity): string {
  const size = `${c.stats.added + c.stats.removed} changed lines in ${c.stats.files} file${c.stats.files === 1 ? "" : "s"}`;
  return [`${c.level}: ${size}`, ...c.reasons].join("; ");
}
