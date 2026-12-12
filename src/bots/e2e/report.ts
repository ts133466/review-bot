import type { Pipeline } from "../../gitlab/client.js";
import { MARKERS } from "../shared.js";
import type { TestHistory } from "./history.js";
import type { Cause, Triage } from "./llm.js";
import type { E2eResults, Failure, Outcome } from "./results.js";

const CAUSE_LABEL: Record<Cause, string> = {
  mr_change: "🔧 This MR",
  test_update_needed: "📝 Test needs update",
  flaky: "🎲 Flaky",
  infrastructure: "🏗️ Infrastructure",
  unclear: "❓ Unclear",
};

export interface ReportInput {
  pipeline: Pipeline;
  results: E2eResults;
  triage: Triage | null;
  /** Why there is no analysis (disabled, error...), shown in the report. */
  triageNote?: string;
  analysedIds: Set<string>;
  history: Map<string, TestHistory>;
  passedAfterRetry: Outcome[];
  botUsername: string;
  model?: string;
  configWarning?: string;
}

const cell = (s: string, max = 120) => {
  const one = s.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

const fence = (s: string, max = 1500) => {
  const t = s.replace(/```/g, "ˋˋˋ").trim();
  return "```text\n" + (t.length > max ? `${t.slice(0, max)}\n…` : t) + "\n```";
};

function duration(sec: number | null | undefined): string {
  if (!sec) return "";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m ? `${m}m ${s}s` : `${s}s`;
}

function historyBadge(f: Failure, h: TestHistory | undefined): string {
  if (f.kind !== "test" || !h) return "";
  const bits: string[] = [];
  if (h.passedOnSameCommit) bits.push("passed earlier on this commit");
  if (h.defaultBranchFailures > 0) bits.push(`fails on default branch ${h.defaultBranchFailures}/${h.defaultBranchRuns}`);
  return bits.length ? ` <sub>(${bits.join("; ")})</sub>` : "";
}

export function renderE2eReport(r: ReportInput): string {
  const { pipeline, results } = r;
  const { counts, failures } = results;
  const byId = new Map((r.triage?.failures ?? []).map((t) => [t.id, t]));

  const headline =
    failures.length > 0
      ? `❌ ${failures.length} failure${failures.length === 1 ? "" : "s"}`
      : pipeline.status === "canceled"
        ? "⚪ Pipeline canceled"
        : "✅ Passed";

  const unit = results.hasJUnit ? "tests" : "jobs";
  const stats = [
    `[Pipeline #${pipeline.id}](${pipeline.web_url})`,
    `\`${pipeline.sha.slice(0, 8)}\``,
    `${counts.passed}/${counts.total} ${unit} passed`,
    counts.failed ? `${counts.failed} failed` : "",
    counts.skipped ? `${counts.skipped} skipped` : "",
    duration(pipeline.duration),
  ].filter(Boolean);

  const parts = [MARKERS.e2e, `### 🧪 E2E tests — ${headline}`, stats.join(" · ")];

  if (!results.hasJUnit) {
    parts.push(
      `<sub>No JUnit report found, so results are per job. Add \`artifacts: reports: junit:\` to the e2e jobs for per-test results and flaky-test tracking.</sub>`,
    );
  }

  if (failures.length) {
    if (r.triage) {
      const tally = new Map<Cause, number>();
      for (const t of r.triage.failures) tally.set(t.cause, (tally.get(t.cause) ?? 0) + 1);
      parts.push(
        `**Likely causes:** ${[...tally].map(([c, n]) => `${CAUSE_LABEL[c]} ×${n}`).join(" · ")}\n\n${r.triage.overall}`,
      );
    }
    if (r.triageNote) parts.push(`<sub>${r.triageNote}</sub>`);

    const rows = failures.slice(0, 50).map((f) => {
      const t = byId.get(f.id);
      const cause = t ? `${CAUSE_LABEL[t.cause]} (${t.confidence})` : r.analysedIds.has(f.id) ? "—" : "not analysed";
      const job = f.job ? `[${cell(f.job.name, 40)}](${f.job.web_url})` : "";
      return `| ${f.id} | ${cell(f.name, 90)}${historyBadge(f, r.history.get(f.testKey))} | ${cause} | ${job} |`;
    });
    parts.push(["| | Failure | Likely cause | Job |", "|---|---|---|---|", ...rows].join("\n"));
    if (failures.length > 50) parts.push(`…and ${failures.length - 50} more.`);

    const details = failures
      .slice(0, 50)
      .map((f) => {
        const t = byId.get(f.id);
        const analysis = t ? `${t.explanation}\n\n**Next step:** ${t.suggested_fix}\n\n` : "";
        const where = f.file ? `\`${f.file}\`\n\n` : "";
        return `<details><summary>${f.id} · ${cell(f.name, 100)}</summary>\n\n${where}${analysis}${fence(f.message)}\n</details>`;
      })
      .join("\n");
    parts.push(details);
  }

  if (r.passedAfterRetry.length) {
    parts.push(
      `🎲 **Flaky on this commit** (failed before, passed now): ${r.passedAfterRetry
        .slice(0, 10)
        .map((o) => `\`${cell(o.name, 60)}\``)
        .join(", ")}`,
    );
  }
  if (r.configWarning) parts.push(`⚠️ ${r.configWarning}`);

  const footer = [`Comment \`@${r.botUsername} retest\` to rerun the e2e jobs.`];
  if (r.triage) footer.push(`Causes are estimated by ${r.model ?? "AI"} from errors, logs and test history; check before acting.`);
  parts.push(`<sub>${footer.join(" ")}</sub>`);
  return parts.join("\n\n");
}
