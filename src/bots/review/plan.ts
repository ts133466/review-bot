import picomatch from "picomatch";
import type { Effort } from "../../ai/types.js";
import type { Config } from "../../config.js";
import type { MrDiff } from "../../gitlab/client.js";

export type ReviewProfile = "simple" | "standard" | "deep";
export interface ReviewPlan {
  profile: ReviewProfile;
  reason: string;
  effort: Effort;
  ordered: MrDiff[];
  changedLines: number;
  eligibleFiles: number;
}

// Plain .txt files can be build inputs (requirements.txt, CMakeLists.txt).
const DOC = /\.(?:md|mdx|markdown|rst|adoc|asciidoc)$|(?:^|\/)(?:readme|changelog|license|notice|contributing)(?:\.txt)?$|(?:^|\/)docs?\/.*\.txt$/i;
const SENSITIVE = new Set([
  "auth", "authentication", "authorization", "authn", "authz", "oauth", "oauth2", "oidc", "sso", "jwt",
  "permission", "permissions", "acl", "rbac", "role", "roles", "login", "session", "sessions", "password",
  "security", "crypto", "encryption", "secret", "secrets", "credentials", "token", "tokens",
  "payment", "payments", "billing", "refund", "refunds", "checkout",
  "migration", "migrations", "schema", "terraform",
]);

function sensitivePath(path: string): boolean {
  // Match both AuthService.ts and auth_service.ts without matching author.ts.
  const words = path.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().split(/[./_-]+/);
  return words.some(word => SENSITIVE.has(word)) || /(?:^|\/)(?:\.gitlab-ci\.ya?ml|\.github\/workflows\/|\.env\b)/i.test(path);
}

function countChanges(diff: string): number {
  let count = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@ ")) inHunk = true;
    // A source line can itself begin with ++ or -- inside a hunk.
    if (!inHunk && (line.startsWith("+++ ") || line.startsWith("--- "))) continue;
    if (line.startsWith("+") || line.startsWith("-")) count++;
  }
  return count;
}

/** Use the full inventory before selectDiffs applies the prompt budget. */
export function planReview(diffs: MrDiff[], ignore: string[], config: Config): ReviewPlan {
  const ignored = picomatch(ignore, { dot: true });
  const extraSensitive = picomatch(config.REVIEW_SENSITIVE_PATHS, { dot: true });
  const sensitive: MrDiff[] = [];
  const code: MrDiff[] = [];
  const docs: MrDiff[] = [];
  const excluded: MrDiff[] = [];
  let changedLines = 0;
  let unknownSize = false;

  for (const d of diffs) {
    const paths = [d.old_path, d.new_path].filter(Boolean);
    if (d.generated_file || paths.some(path => ignored(path))) {
      excluded.push(d);
      continue;
    }
    changedLines += countChanges(d.diff || "");
    const documentation = paths.every(path => DOC.test(path));
    if (paths.some(path => extraSensitive(path) || (!documentation && sensitivePath(path)))) sensitive.push(d);
    else if (documentation) docs.push(d);
    else code.push(d);
    if (!documentation && (d.collapsed || d.too_large || (!d.diff && !d.renamed_file))) unknownSize = true;
  }

  const eligibleFiles = diffs.length - excluded.length;
  const ordered = [...sensitive, ...code, ...excluded, ...docs];
  const plan = (profile: ReviewProfile, reason: string, effort: Effort): ReviewPlan =>
    ({ profile, reason, effort, ordered, changedLines, eligibleFiles });

  if (!config.REVIEW_ADAPTIVE) return plan("standard", "adaptive routing disabled", config.REVIEW_EFFORT);
  const deep = config.REVIEW_DEEP_EFFORT ?? config.REVIEW_EFFORT;
  if (sensitive.length) return plan("deep", "sensitive path", deep);
  if (!eligibleFiles) return plan("simple", "no eligible files", config.REVIEW_SIMPLE_EFFORT);
  if (!code.length) return plan("simple", "documentation only", config.REVIEW_SIMPLE_EFFORT);
  if (changedLines >= config.REVIEW_DEEP_LINES) return plan("deep", "changed line threshold reached", deep);
  if (eligibleFiles >= config.REVIEW_DEEP_FILES) return plan("deep", "file threshold reached", deep);
  if (unknownSize) return plan("standard", "incomplete diff", config.REVIEW_STANDARD_EFFORT);
  if (eligibleFiles <= 2 && changedLines <= 40) return plan("simple", "small change", config.REVIEW_SIMPLE_EFFORT);
  return plan("standard", "regular change", config.REVIEW_STANDARD_EFFORT);
}
