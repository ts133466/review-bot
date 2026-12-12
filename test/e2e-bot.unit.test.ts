import { describe, expect, it } from "vitest";
import { historyFor, passedAfterEarlierFailure, recordRun } from "../src/bots/e2e/history.js";
import { renderE2eReport } from "../src/bots/e2e/report.js";
import { cleanJobLog, collectResults, e2eDidNotRun } from "../src/bots/e2e/results.js";
import { openDb } from "../src/db.js";
import type { CiJob, Pipeline, TestReport } from "../src/gitlab/client.js";
import { mrIidFromRef, parseCommand, routeHook } from "../src/gitlab/events.js";
import { DEFAULT_E2E_JOBS } from "../src/repoConfig.js";

const job = (id: number, name: string, status: string, over: Partial<CiJob> = {}): CiJob => ({
  id, name, status, stage: "test", web_url: `http://gl/jobs/${id}`, allow_failure: false, duration: 10, ...over,
});

const report = (suites: [string, [string, string, string][]][]): TestReport => ({
  total_time: 1,
  total_count: 0,
  test_suites: suites.map(([name, cases]) => ({
    name, total_time: 1, total_count: cases.length, success_count: 0, failed_count: 0, skipped_count: 0, error_count: 0,
    test_cases: cases.map(([cls, n, status]) => ({ classname: cls, name: n, status: status as "success", execution_time: 1, system_output: status === "failed" ? "Timeout 30000ms waiting for locator('#pay')" : null })),
  })),
});

describe("pipeline routing", () => {
  const opts = { botUsername: "bot", reviewDrafts: false };
  const hook = (status: string, extra: object = {}) => ({
    object_kind: "pipeline",
    project: { id: 7, default_branch: "main" },
    object_attributes: { id: 55, ref: "refs/merge-requests/3/head", sha: "abc", status, finished_at: "2026-12-12T10:00:00Z" },
    ...extra,
  });

  it("queues a report for finished pipelines, keyed by finish time", () => {
    expect(routeHook(hook("failed"), opts)).toEqual({
      jobs: [{ kind: "e2e_report", projectId: 7, mrIid: 3, headSha: "abc", dedupeSuffix: "p55:2026-12-12T10:00:00Z", payload: { pipelineId: 55, ref: "refs/merge-requests/3/head" } }],
    });
  });
  it("also queues the post-merge report for finished default-branch pipelines", () => {
    const onMain = { ...hook("success"), object_attributes: { id: 60, ref: "main", sha: "m", status: "success", finished_at: "t" } };
    const r = routeHook(onMain, opts);
    expect("jobs" in r && r.jobs.map((j) => j.kind)).toEqual(["e2e_report", "postmerge_pipeline"]);
  });
  it("queues e2e_play when manual jobs wait, but not on the default branch", () => {
    const builds = [{ id: 1, name: "e2e", status: "manual" }];
    expect(routeHook(hook("manual", { builds }), opts)).toMatchObject({ jobs: [{ kind: "e2e_play" }] });
    const onMain = { ...hook("manual", { builds }), object_attributes: { id: 56, ref: "main", sha: "x", status: "manual" } };
    expect("ignored" in routeHook(onMain, opts)).toBe(true);
    expect("ignored" in routeHook(hook("running"), opts)).toBe(true);
  });
  it("reads the MR from merge request refs", () => {
    expect(mrIidFromRef("refs/merge-requests/12/merge")).toBe(12);
    expect(mrIidFromRef("feature/x")).toBeNull();
  });
  it("maps retest and e2e commands to an e2e_run job", () => {
    expect(parseCommand("@bot retest", "bot")).toBe("retest");
    expect(parseCommand("/bot e2e", "bot")).toBe("retest");
    const note = {
      object_kind: "note", user: { username: "alice" }, project: { id: 7 },
      object_attributes: { id: 9, note: "@bot retest", noteable_type: "MergeRequest" }, merge_request: { iid: 3 },
    };
    expect(routeHook(note, opts)).toMatchObject({ jobs: [{ kind: "e2e_run", mrIid: 3, dedupeSuffix: "note-9" }] });
  });
});

describe("collectResults", () => {
  it("uses JUnit results of e2e suites only, groups parallel jobs, and links failures to jobs", () => {
    const jobs = [job(1, "unit", "failed"), job(2, "e2e 1/2", "failed"), job(3, "e2e 2/2", "success"), job(4, "lint", "success")];
    const r = collectResults(
      jobs,
      report([
        ["unit", [["math", "adds", "failed"]]],
        ["e2e", [["checkout.spec.ts", "pays", "failed"], ["login.spec.ts", "logs in", "success"], ["x", "skip me", "skipped"]]],
      ]),
      DEFAULT_E2E_JOBS,
    );
    expect(r.hasJUnit).toBe(true);
    expect(r.counts).toEqual({ total: 3, passed: 1, failed: 1, skipped: 1 });
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0]).toMatchObject({ id: "F1", kind: "test", name: "checkout.spec.ts › pays", suite: "e2e", testKey: "e2e::checkout.spec.ts::pays" });
    expect(r.failures[0]!.job?.id).toBe(2);
  });

  it("reports a failed e2e job without a JUnit report as a job failure and counts jobs", () => {
    const r = collectResults([job(5, "selenium-tests", "failed", { failure_reason: "script_failure" }), job(6, "playwright", "success")], null, DEFAULT_E2E_JOBS);
    expect(r.hasJUnit).toBe(false);
    expect(r.counts).toEqual({ total: 2, passed: 1, failed: 1, skipped: 0 });
    expect(r.failures[0]).toMatchObject({ kind: "job", name: 'Job "selenium-tests" failed', message: "GitLab failure reason: script_failure" });
  });

  it("ignores allow_failure jobs and knows when e2e never ran", () => {
    const r = collectResults([job(7, "e2e-optional", "failed", { allow_failure: true })], null, DEFAULT_E2E_JOBS);
    expect(r.failures).toHaveLength(0);
    expect(e2eDidNotRun([job(8, "e2e", "manual")])).toBe(true);
    expect(e2eDidNotRun([job(8, "e2e", "failed")])).toBe(false);
  });
});

describe("cleanJobLog", () => {
  it("strips colours, section markers and progress redraws, and keeps the end", () => {
    const raw = "\x1b[0Ksection_start:1700000000:install\r\x1b[0K\x1b[32;1mInstalling\x1b[0;m\nprogress 10%\rprogress 100%\n\n\n\nError: boom";
    expect(cleanJobLog(raw, 1000)).toBe("Installing\nprogress 100%\n\nError: boom");
    const long = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    const tail = cleanJobLog(long, 50);
    expect(tail.startsWith("[...")).toBe(true);
    expect(tail.endsWith("line 99")).toBe(true);
  });
});

describe("test history", () => {
  it("spots tests that passed on the same commit and failures on the default branch", () => {
    const db = openDb(":memory:");
    const run = (pipelineId: number, sha: string, ref: string, isDefaultBranch: boolean, status: string) =>
      recordRun(db, { projectId: 1, pipelineId, runKey: `r${pipelineId}`, sha, ref, isDefaultBranch }, [{ testKey: "t", name: "t", status: status as "success" }]);

    run(1, "m1", "main", true, "success");
    run(2, "m2", "main", true, "failed");
    run(3, "m3", "main", true, "success");
    run(10, "feat", "feature", false, "success");
    expect(run(10, "feat", "feature", false, "success")).toBe(false); // same run twice is ignored

    const h = historyFor(db, 1, "feat", ["t", "never-seen"]);
    expect(h.get("t")).toEqual({ passedOnSameCommit: true, defaultBranchRuns: 3, defaultBranchFailures: 1 });
    expect(h.get("never-seen")).toEqual({ passedOnSameCommit: false, defaultBranchRuns: 0, defaultBranchFailures: 0 });

    run(11, "feat2", "feature", false, "failed");
    expect(passedAfterEarlierFailure(db, 1, "feat2", [{ testKey: "t", name: "t", status: "success" }])).toHaveLength(1);
    expect(passedAfterEarlierFailure(db, 1, "feat", [{ testKey: "t", name: "t", status: "success" }])).toHaveLength(0);
  });
});

describe("renderE2eReport", () => {
  const pipeline: Pipeline = { id: 55, project_id: 7, sha: "abcdef1234", ref: "x", status: "failed", web_url: "http://gl/p/55", updated_at: "", duration: 372 };
  const results = collectResults([job(2, "e2e", "failed")], report([["e2e", [["checkout", "pays | twice", "failed"], ["login", "ok", "success"]]]]), DEFAULT_E2E_JOBS);

  it("shows counts, causes, a safe table and details", () => {
    const md = renderE2eReport({
      pipeline, results, analysedIds: new Set(["F1"]), passedAfterRetry: [{ testKey: "k", name: "login remembers me", status: "success" }],
      history: new Map([["e2e::checkout::pays | twice", { passedOnSameCommit: false, defaultBranchRuns: 10, defaultBranchFailures: 4 }]]),
      triage: { overall: "Checkout times out.", failures: [{ id: "F1", cause: "flaky", confidence: "medium", explanation: "Fails 4/10 on main.", suggested_fix: "Wait for the network call." }] },
      botUsername: "bot", model: "claude-opus-5-5",
    });
    expect(md).toContain("<!-- gitlab-bots:e2e-report -->");
    expect(md).toContain("### 🧪 E2E tests — ❌ 1 failure");
    expect(md).toContain("1/2 tests passed · 1 failed · 6m 12s");
    expect(md).toContain("**Likely causes:** 🎲 Flaky ×1");
    expect(md).toContain("checkout › pays \\| twice");
    expect(md).toContain("fails on default branch 4/10");
    expect(md).toContain("**Next step:** Wait for the network call.");
    expect(md).toContain("Flaky on this commit");
    expect(md).toContain("`@bot retest`");
  });

  it("shows a pass, and explains missing analysis", () => {
    const ok = collectResults([job(2, "e2e", "success")], null, DEFAULT_E2E_JOBS);
    const md = renderE2eReport({ pipeline: { ...pipeline, status: "success" }, results: ok, triage: null, analysedIds: new Set(), history: new Map(), passedAfterRetry: [], botUsername: "bot" });
    expect(md).toContain("✅ Passed");
    expect(md).toContain("No JUnit report found");

    const md2 = renderE2eReport({ pipeline, results, triage: null, triageNote: "Failure analysis unavailable: x", analysedIds: new Set(), history: new Map(), passedAfterRetry: [], botUsername: "bot" });
    expect(md2).toContain("Failure analysis unavailable: x");
    expect(md2).toContain("not analysed");
  });
});
