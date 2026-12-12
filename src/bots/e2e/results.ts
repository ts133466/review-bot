/**
 * Picks the e2e jobs out of a pipeline and turns GitLab's JUnit test report
 * (or, without one, the failed jobs) into a list of failures to report.
 */
import picomatch from "picomatch";
import type { CiJob, TestCase, TestReport } from "../../gitlab/client.js";

export interface Failure {
  /** Short id ("F1") that Claude uses to refer to this failure. */
  id: string;
  /** "test": a failed JUnit test case. "job": an e2e job failed with no failed test in the report (crash, setup error). */
  kind: "test" | "job";
  name: string;
  suite: string;
  testKey: string;
  file?: string | null;
  message: string;
  stack?: string | null;
  job?: CiJob;
}

export interface Outcome {
  testKey: string;
  name: string;
  status: TestCase["status"];
}

export interface E2eResults {
  e2eJobs: CiJob[];
  failedJobs: CiJob[];
  hasJUnit: boolean;
  counts: { total: number; passed: number; failed: number; skipped: number };
  failures: Failure[];
  outcomes: Outcome[];
}

const RAN = new Set(["success", "failed", "canceled"]);

/** Job names aren't paths: "/" in parallel names ("e2e 1/3") must not stop a "*e2e*" match. */
export function e2eMatcher(globs: string[]): (name: string) => boolean {
  const m = picomatch(globs.map((g) => g.replace(/\//g, " ")), { nocase: true, dot: true });
  return (name) => m(name.replace(/\//g, " "));
}

/** GitLab groups parallel jobs ("e2e 1/3", "e2e 2/3") into one suite named "e2e". */
function baseJobName(name: string): string {
  return name.replace(/\s+\d+\/\d+$/, "").replace(/:\s*\[.*\]$/, "");
}

export function testKey(suite: string, tc: Pick<TestCase, "classname" | "name">): string {
  return `${suite}::${tc.classname}::${tc.name}`;
}

export function collectResults(jobs: CiJob[], report: TestReport | null, globs: string[]): E2eResults {
  const isE2e = e2eMatcher(globs);
  const e2eJobs = jobs.filter((j) => isE2e(j.name));
  const e2eBaseNames = new Set(e2eJobs.map((j) => baseJobName(j.name)));
  const failedJobs = e2eJobs.filter((j) => j.status === "failed" && !j.allow_failure);
  const failures: Failure[] = [];
  const outcomes: Outcome[] = [];
  const counts = { total: 0, passed: 0, failed: 0, skipped: 0 };
  const failedSuites = new Set<string>();

  const suites = (report?.test_suites ?? []).filter((s) => isE2e(s.name) || e2eBaseNames.has(s.name));
  for (const suite of suites) {
    for (const tc of suite.test_cases) {
      const key = testKey(suite.name, tc);
      outcomes.push({ testKey: key, name: tc.name, status: tc.status });
      counts.total++;
      if (tc.status === "success") counts.passed++;
      else if (tc.status === "skipped") counts.skipped++;
      else {
        counts.failed++;
        failedSuites.add(suite.name);
        const job =
          failedJobs.find((j) => baseJobName(j.name) === suite.name) ?? e2eJobs.find((j) => baseJobName(j.name) === suite.name);
        failures.push({
          id: `F${failures.length + 1}`,
          kind: "test",
          name: tc.classname && !tc.name.includes(tc.classname) ? `${tc.classname} › ${tc.name}` : tc.name,
          suite: suite.name,
          testKey: key,
          file: tc.file,
          message: (tc.system_output ?? "").trim() || "(no failure message in the JUnit report)",
          stack: tc.stack_trace,
          job,
        });
      }
    }
  }

  // A failed e2e job with no failed test behind it: it crashed, timed out, or never got to run the tests.
  for (const j of failedJobs) {
    if (failedSuites.has(baseJobName(j.name))) continue;
    failures.push({
      id: `F${failures.length + 1}`,
      kind: "job",
      name: `Job "${j.name}" failed`,
      suite: baseJobName(j.name),
      testKey: `job::${baseJobName(j.name)}`,
      message: j.failure_reason ? `GitLab failure reason: ${j.failure_reason}` : "The job failed; see its log.",
      job: j,
    });
  }

  if (suites.length === 0) {
    // No JUnit report: count jobs instead of tests.
    const ran = e2eJobs.filter((j) => RAN.has(j.status));
    counts.total = ran.length;
    counts.passed = ran.filter((j) => j.status === "success").length;
    counts.failed = failedJobs.length;
    counts.skipped = 0;
  }

  return { e2eJobs, failedJobs, hasJUnit: suites.length > 0, counts, failures, outcomes };
}

/** e2e jobs exist but none of them ran (still manual, skipped, or created). */
export function e2eDidNotRun(e2eJobs: CiJob[]): boolean {
  return e2eJobs.length > 0 && !e2eJobs.some((j) => RAN.has(j.status));
}

/**
 * Makes a GitLab job log readable for a model: drops colour codes and
 * collapsible-section markers, keeps only the final state of lines that were
 * redrawn with carriage returns (progress bars), and keeps the end of the log.
 */
export function cleanJobLog(raw: string, maxChars: number): string {
  const text = raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/section_(?:start|end):\d+:[^\r\n]*\r?/g, "")
    .split("\n")
    .map((line) => {
      const parts = line.split("\r").filter((p) => p.length > 0);
      return parts.length ? parts[parts.length - 1]! : "";
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length <= maxChars) return text;
  const tail = text.slice(text.length - maxChars);
  const firstBreak = tail.indexOf("\n");
  return `[... ${text.length - maxChars} earlier characters omitted ...]\n${firstBreak >= 0 ? tail.slice(firstBreak + 1) : tail}`;
}
