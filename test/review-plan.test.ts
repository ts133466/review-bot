import { expect, it } from "vitest";
import { DEFAULT_IGNORE, selectDiffs } from "../src/bots/review/diff.js";
import { planReview } from "../src/bots/review/plan.js";
import { loadConfig } from "../src/config.js";
import type { MrDiff } from "../src/gitlab/client.js";

const config = loadConfig({
  GITLAB_URL: "https://gitlab.example.org", GITLAB_TOKEN: "test", GITLAB_WEBHOOK_SECRET: "test-webhook-secret",
});
const file = (path: string, lines = 1, overrides: Partial<MrDiff> = {}): MrDiff => ({
  old_path: path, new_path: path, diff: `@@ -0,0 +1,${lines} @@\n` + "+line\n".repeat(lines),
  new_file: false, renamed_file: false, deleted_file: false, ...overrides,
});

it.each([
  [1, 40, "simple", "low"], [2, 40, "simple", "low"], [2, 41, "standard", "medium"],
  [3, 3, "standard", "medium"], [14, 499, "standard", "medium"],
  [15, 15, "deep", "high"], [1, 500, "deep", "high"],
] as const)("routes %i files with %i changed lines to %s", (count, changedLines, profile, effort) => {
  const diffs = Array.from({ length: count }, (_, i) => file(`src/author-${i}.ts`, i ? 1 : changedLines - count + 1));
  expect(planReview(diffs, [], config)).toMatchObject({ eligibleFiles: count, changedLines, profile, effort });
});

it("counts additions and removals, ignoring headers, context and hunk markers", () => {
  const diff = "--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n--- value\n+++ value\n context\n@@ -10 +10 @@\n-x\n+y\n";
  expect(planReview([file("a.ts", 0, { diff })], [], config).changedLines).toBe(4);
});

it("keeps large documentation-only changes simple, including SECURITY.md", () => {
  const docs = [file("SECURITY.md", 600), file("docs/auth.rst"), file("README")];
  expect(planReview(docs, [], { ...config, REVIEW_DEEP_FILES: 2 }))
    .toMatchObject({ profile: "simple", changedLines: 602, eligibleFiles: 3, effort: "low" });
  expect(planReview([file("requirements.txt", 600)], [], config).profile).toBe("deep");
});

it.each(["auth/login.ts", "config/permissions.yml", "PaymentService.java", "security.js", "db/migrations/1.sql", ".gitlab-ci.yml"])(
  "elevates sensitive changes even when the diff is unavailable (%s)", path => {
    const plan = planReview([file(path, 0, { diff: "", collapsed: true })], [], config);
    expect(plan).toMatchObject({ profile: "deep", effort: "high", eligibleFiles: 1, changedLines: 0 });
    expect(plan.reason).not.toContain(path);
  },
);

it("includes deletions, collapsed files and renames in the inventory before truncation", () => {
  const diffs = [
    file("a.ts", 0, { deleted_file: true, diff: "@@ -1,2 +0,0 @@\n-a\n-b\n" }),
    file("b.ts", 0, { collapsed: true, diff: "" }),
    file("c.ts", 0, { renamed_file: true, old_path: "d.ts", diff: "" }),
  ];
  expect(planReview(diffs, [], { ...config, REVIEW_DEEP_FILES: 3 }))
    .toMatchObject({ profile: "deep", eligibleFiles: 3, changedLines: 2 });
  expect(planReview([diffs[1]!], [], config).profile).toBe("standard");
  expect(planReview([file("new.ts", 0, { renamed_file: true, old_path: "auth.ts", diff: "" })], [], config).profile).toBe("deep");
});

it("retains all files for reporting but excludes generated files and ignored paths on both sides of a rename", () => {
  const diffs = [
    file("auth.ts", 500, { generated_file: true }),
    file("visible.ts", 500, { old_path: "private/payment.ts", renamed_file: true }),
    file("private/hidden.ts", 500, { old_path: "security.ts", renamed_file: true }),
    file("src/author.ts", 12),
  ];
  const plan = planReview(diffs, ["private/**"], config);
  expect(plan).toMatchObject({ profile: "simple", eligibleFiles: 1, changedLines: 12 });
  expect(plan.ordered).toHaveLength(diffs.length);
  expect(plan.ordered).toEqual(expect.arrayContaining(diffs));
});

it("prioritizes sensitive changes before the budget is applied and preserves order within each group", () => {
  const docs = file("readme.md");
  const ordinary = file("a.ts");
  const custom = file("src/b.ts", 1, { renamed_file: true, old_path: ".private/b.ts" });
  const sensitive = file("src/auth.ts");
  const diffs = [docs, ordinary, custom, sensitive];
  const plan = planReview(diffs, DEFAULT_IGNORE, { ...config, REVIEW_SENSITIVE_PATHS: [".private/**"] });
  expect(plan.ordered).toEqual([custom, sensitive, ordinary, docs]);
  expect(diffs).toEqual([docs, ordinary, custom, sensitive]);
  const budget = selectDiffs([custom], [], 1000).files[0]!.annotated.length;
  expect(selectDiffs(plan.ordered, DEFAULT_IGNORE, budget).files.map(f => f.newPath)).toEqual(["src/b.ts"]);
  expect(planReview([custom], [], { ...config, REVIEW_SENSITIVE_PATHS: [".private/**"] }).profile).toBe("deep");
});

it("applies configured thresholds and effort overrides including the fixed-effort mode", () => {
  const options = { ...config, REVIEW_EFFORT: "xhigh" as const, REVIEW_DEEP_LINES: 10 };
  expect(planReview([file("a.ts", 10)], [], options)).toMatchObject({ profile: "deep", effort: "xhigh" });
  expect(planReview([file("a.ts", 10)], [], { ...options, REVIEW_DEEP_EFFORT: "max" }).effort).toBe("max");
  expect(planReview([file("a.ts")], [], { ...options, REVIEW_SIMPLE_EFFORT: "medium" }).effort).toBe("medium");
  expect(planReview([file("a.ts", 99)], [], { ...config, REVIEW_STANDARD_EFFORT: "high" }).effort).toBe("high");
  expect(planReview([file("auth.ts", 600)], [], { ...options, REVIEW_ADAPTIVE: false }))
    .toMatchObject({ profile: "standard", effort: "xhigh", changedLines: 600, eligibleFiles: 1 });
});
