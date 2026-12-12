import { describe, expect, it } from "vitest";
import { categoryFromMr, parseManualEntry, titleAsEntry } from "../src/bots/postmerge/changelog.js";
import { refSlug, renderPostMergeNote, renderReleaseNotes } from "../src/bots/postmerge/render.js";
import { findMergedBySha, getMerged, saveMerged, type MergedMr } from "../src/bots/postmerge/store.js";
import { openDb } from "../src/db.js";
import { parseCommandWithArgs, routeHook } from "../src/gitlab/events.js";

const record = (over: Partial<MergedMr> = {}): MergedMr => ({
  projectId: 7, mrIid: 3, title: "Discount codes", author: "alice", webUrl: "http://gl/mr/3", targetBranch: "main",
  mergedAt: "2026-12-12T10:00:00Z", shas: ["merge1", "head1"], category: "feature", entry: "Customers can apply discount codes.",
  userFacing: true, breakingNote: null, entrySource: "ai", pipeline: null, cleanup: null, releasedIn: null, ...over,
});

describe("commands and routing", () => {
  it("parses changelog text after the command", () => {
    expect(parseCommandWithArgs("@bot changelog fix: Handles empty carts.", "bot")).toEqual({ cmd: "changelog", args: "fix: Handles empty carts." });
    expect(parseCommandWithArgs("/bot changelog skip", "bot")).toEqual({ cmd: "changelog", args: "skip" });
    expect(parseCommandWithArgs("@bot changelog", "bot")).toEqual({ cmd: "changelog", args: "" });
  });

  it("queues release notes for a pushed tag, keyed by commit, and ignores deleted tags", () => {
    const opts = { botUsername: "bot", reviewDrafts: false };
    const hook = (after: string) => ({ object_kind: "tag_push", ref: "refs/tags/v1.2.0", after, checkout_sha: "c0ffee", project: { id: 7 } });
    expect(routeHook(hook("a".repeat(40)), opts)).toEqual({
      jobs: [{ kind: "release_notes", projectId: 7, mrIid: 0, headSha: "c0ffee", dedupeSuffix: "v1.2.0", payload: { tag: "v1.2.0" } }],
    });
    expect("ignored" in routeHook(hook("0".repeat(40)), opts)).toBe(true);
  });
});

describe("helpers", () => {
  it("slugs branches like CI_COMMIT_REF_SLUG", () => {
    expect(refSlug("Feature/Discount_Codes")).toBe("feature-discount-codes");
    expect(refSlug("-x-")).toBe("x");
    expect(refSlug("a".repeat(80))).toHaveLength(63);
  });

  it("picks a category from labels, then a conventional-commit title", () => {
    expect(categoryFromMr(["type::bug"], "Anything")).toBe("fix");
    expect(categoryFromMr(["Security"], "feat: x")).toBe("security");
    expect(categoryFromMr([], "feat(cart): add coupons")).toBe("feature");
    expect(categoryFromMr([], "chore: bump deps")).toBe("internal");
    expect(categoryFromMr([], "Add coupons")).toBe("improvement");
  });

  it("turns an MR title into a release-note line", () => {
    expect(titleAsEntry("fix(cart): handle empty cart")).toBe("Handle empty cart");
    expect(titleAsEntry("Add coupons")).toBe("Add coupons");
    expect(titleAsEntry("feat!: drop v1 API")).toBe("Drop v1 API");
  });

  it("reads an optional section prefix from a manual entry", () => {
    expect(parseManualEntry("Fix: Empty carts no longer crash.")).toEqual({ category: "fix", entry: "Empty carts no longer crash." });
    expect(parseManualEntry("Empty carts no longer crash.")).toEqual({ category: null, entry: "Empty carts no longer crash." });
  });
});

describe("store", () => {
  it("saves, updates and finds merged MRs by any of their commits", () => {
    const db = openDb(":memory:");
    saveMerged(db, record());
    saveMerged(db, record({ mrIid: 4, shas: ["merge2"], mergedAt: null }));
    expect(findMergedBySha(db, 7, "head1").map((m) => m.mrIid)).toEqual([3]);
    expect(findMergedBySha(db, 7, "merge2")).toEqual([]); // not merged yet
    saveMerged(db, { ...getMerged(db, 7, 3)!, releasedIn: "v1.0.0", pipeline: { id: 1, status: "success", webUrl: "u", failedJobs: [], deployments: [] } });
    expect(getMerged(db, 7, 3)).toMatchObject({ releasedIn: "v1.0.0", pipeline: { id: 1 }, userFacing: true });
  });
});

describe("renderPostMergeNote", () => {
  const opts = { botUsername: "bot", changelog: true, pipelineReport: true };
  it("shows the entry, a waiting pipeline and how to edit", () => {
    const md = renderPostMergeNote(record(), opts);
    expect(md).toContain("<!-- gitlab-bots:post-merge -->");
    expect(md).toContain("**Release note** · ✨ Features\n> Customers can apply discount codes.");
    expect(md).toContain("⏳ waiting");
    expect(md).toContain("`@bot changelog skip`");
  });
  it("shows pipeline result, deployments, cleanup, breaking change and release", () => {
    const md = renderPostMergeNote(
      record({
        breakingNote: "The /v1/coupons endpoint was removed.",
        pipeline: { id: 70, status: "failed", webUrl: "http://gl/p/70", failedJobs: [{ name: "smoke", url: "http://gl/j/1" }], deployments: [{ environment: "staging", url: "https://staging.example", status: "success" }] },
        cleanup: { stopped: ["review/feat"], errors: [] },
        releasedIn: "v1.1.0",
      }),
      { ...opts, releaseUrl: "http://gl/rel" },
    );
    expect(md).toContain("**Pipeline on `main`:** ❌ failed · [#70](http://gl/p/70) · failed: [smoke](http://gl/j/1)");
    expect(md).toContain("🌐 Deployed to [staging](https://staging.example)");
    expect(md).toContain("🧹 Stopped environment `review/feat`");
    expect(md).toContain("⚠️ **Breaking change:** The /v1/coupons endpoint was removed.");
    expect(md).toContain("📦 **Released in** [v1.1.0](http://gl/rel)");
    expect(md).not.toContain("changelog skip"); // released: editing here no longer changes anything
  });
});

describe("renderReleaseNotes", () => {
  it("groups by section, lists breaking changes first, folds internal changes", () => {
    const md = renderReleaseNotes("v1.1.0", "v1.0.0", [
      { iid: 3, webUrl: "u3", author: "alice", category: "feature", entry: "Discount codes.", userFacing: true, breakingNote: "Old coupons API removed." },
      { iid: 4, webUrl: "u4", author: "bob", category: "fix", entry: "Empty carts work.", userFacing: true, breakingNote: null },
      { iid: 5, webUrl: "u5", author: "alice", category: "internal", entry: "Moved pricing code.", userFacing: false, breakingNote: null },
    ]);
    expect(md.startsWith("<!-- gitlab-bots:release-notes -->\n\n## v1.1.0")).toBe(true);
    expect(md.indexOf("Breaking changes")).toBeLessThan(md.indexOf("✨ Features"));
    expect(md).toContain("### ✨ Features\n- Discount codes. ([!3](u3))");
    expect(md).toContain("### 🐛 Fixes\n- Empty carts work. ([!4](u4))");
    expect(md).toContain("<details><summary>🔧 Internal (1)</summary>");
    expect(md).toContain("**Contributors:** alice, bob");
    expect(md).not.toContain("@alice");
    expect(md).toContain("3 merged MRs since v1.0.0");
  });
});
