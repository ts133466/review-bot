/**
 * Project rules from `.gitlab-bot.yml` (`review.rules`): which parts of a repository matter most,
 * and what the reviewer should check there.
 */
import picomatch from "picomatch";
import { IMPORTANCE, type Importance, type ReviewRule } from "../../repoConfig.js";
import type { Severity } from "./llm.js";

export interface FileRules {
  /** Highest importance among the rules that cover the file; "normal" when none do. */
  importance: Importance;
  /** The rules covering the file, most important first (ties: order in the config file). */
  rules: ReviewRule[];
  /** Inline-comment threshold from the most important covering rule that sets one, if any. */
  minSeverity?: Severity;
}

export interface CompiledRules {
  forPath(path: string): FileRules;
  /** Sorting weight for diff selection: critical files claim the size budget first. */
  priority(path: string): number;
}

/** Lower index = more important. */
export const importanceRank = (i: Importance) => IMPORTANCE.indexOf(i);

export function compileRules(rules: ReviewRule[]): CompiledRules {
  const matchers = rules.map((rule, order) => ({ rule, order, test: picomatch(rule.paths, { dot: true }) }));
  const cache = new Map<string, FileRules>();
  const forPath = (path: string): FileRules => {
    const hit = cache.get(path);
    if (hit) return hit;
    const matching = matchers
      .filter((m) => m.test(path))
      .sort((a, b) => importanceRank(a.rule.importance) - importanceRank(b.rule.importance) || a.order - b.order)
      .map((m) => m.rule);
    const res: FileRules = {
      importance: matching[0]?.importance ?? "normal",
      rules: matching,
      minSeverity: matching.find((r) => r.min_severity)?.min_severity,
    };
    cache.set(path, res);
    return res;
  };
  return {
    forPath,
    priority: (path) => IMPORTANCE.length - importanceRank(forPath(path).importance),
  };
}

/** Rules that cover at least one of these files, in config order, with the files they cover. */
export function touchedRules(rules: ReviewRule[], compiled: CompiledRules, paths: string[]): { rule: ReviewRule; files: string[] }[] {
  return rules
    .map((rule) => ({ rule, files: paths.filter((p) => compiled.forPath(p).rules.includes(rule)) }))
    .filter((t) => t.files.length > 0);
}
