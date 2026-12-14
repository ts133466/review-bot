import { GitLabError, type CiJob, type MergeRequest, type Pipeline, type TestReport } from "../../gitlab/client.js";
import type { Job } from "../../queue.js";
import { loadRepoConfig, type RepoConfig } from "../../repoConfig.js";
import { DEFAULT_IGNORE, selectDiffs } from "../review/diff.js";
import { MARKERS, parsePayload, upsertBotNote, type BotDeps } from "../shared.js";
import { historyFor, passedAfterEarlierFailure, recordRun } from "./history.js";
import { triageWithAi, type Triage } from "./llm.js";
import { renderE2eReport } from "./report.js";
import { cleanJobLog, collectResults, e2eDidNotRun, e2eMatcher } from "./results.js";

const FINISHED = new Set(["success", "failed", "canceled"]);
const MAX_LOGS = 5;

interface PipelinePayload {
  pipelineId: number;
}

/** The open MR a pipeline belongs to: from the job, the MR ref, or the commit. */
async function findMergeRequest(deps: BotDeps, job: Job, pipeline: Pipeline): Promise<MergeRequest | null> {
  if (job.mr_iid) return deps.gitlab.getMergeRequest(job.project_id, job.mr_iid);
  const mrs = await deps.gitlab.listMergeRequestsForCommit(job.project_id, pipeline.sha);
  const open = mrs.filter((m) => m.state === "opened" && m.source_branch === pipeline.ref);
  return open[0] ? deps.gitlab.getMergeRequest(job.project_id, open[0].iid) : null;
}

async function repoConfigFor(deps: BotDeps, projectId: number, branch: string) {
  return loadRepoConfig(deps.gitlab, projectId, branch);
}

/** A pipeline finished: record e2e outcomes and, for an MR, post or update the e2e report. */
export async function runE2eReport(job: Job, deps: BotDeps): Promise<string | undefined> {
  const { gitlab, db, config, log } = deps;
  const { pipelineId } = parsePayload<PipelinePayload>(job.payload);
  if (!pipelineId) return "no pipeline id";

  const pipeline = await gitlab.getPipeline(job.project_id, pipelineId);
  if (!FINISHED.has(pipeline.status)) return `pipeline is ${pipeline.status}`;
  const runKey = pipeline.finished_at ?? pipeline.updated_at;
  const done = db
    .prepare(`SELECT 1 FROM e2e_reports WHERE project_id = ? AND pipeline_id = ? AND finished_at = ?`)
    .get(job.project_id, pipelineId, runKey);
  if (done) return "already reported";

  const project = await gitlab.getProject(job.project_id);
  const isDefaultBranch = pipeline.ref === project.default_branch;
  const mr = isDefaultBranch ? null : await findMergeRequest(deps, job, pipeline);
  const { config: repo, warning } = await repoConfigFor(deps, job.project_id, mr?.target_branch ?? project.default_branch);
  if (!repo.e2e.enabled) return "e2e disabled in .gitlab-bot.yml";

  const jobs = await gitlab.listPipelineJobs(job.project_id, pipelineId);
  const isE2e = e2eMatcher(repo.e2e.jobs);
  const e2eJobs = jobs.filter((j) => isE2e(j.name));
  if (e2eJobs.length === 0) return "no e2e jobs in pipeline";
  if (e2eDidNotRun(e2eJobs)) return "e2e jobs did not run";

  const report: TestReport | null = await gitlab.getPipelineTestReport(job.project_id, pipelineId).catch((e) => {
    log.warn({ err: e, pipelineId }, "could not read test report; using job results");
    return null;
  });
  const results = collectResults(jobs, report, repo.e2e.jobs);

  // History first (so this run isn't its own evidence), then record this run.
  const history = historyFor(db, job.project_id, pipeline.sha, results.failures.map((f) => f.testKey));
  const passedAfterRetry = passedAfterEarlierFailure(db, job.project_id, pipeline.sha, results.outcomes);
  recordRun(
    db,
    { projectId: job.project_id, pipelineId, runKey, sha: pipeline.sha, ref: pipeline.ref, isDefaultBranch },
    results.outcomes,
  );

  const markDone = () =>
    db.prepare(`INSERT OR IGNORE INTO e2e_reports (project_id, pipeline_id, finished_at) VALUES (?, ?, ?)`).run(job.project_id, pipelineId, runKey);

  if (!mr) {
    markDone();
    return isDefaultBranch ? "default-branch results recorded" : "no open MR for this pipeline";
  }
  if (mr.sha !== pipeline.sha) {
    markDone();
    return "pipeline is for an older commit of the MR";
  }

  let triage: Triage | null = null;
  let triageNote: string | undefined;
  let model: string | undefined;
  const analysed = results.failures.slice(0, config.E2E_MAX_FAILURES);

  if (analysed.length && repo.e2e.explain_failures) {
    try {
      const out = await triageWithAi(
        deps.ai.e2e,
        await triageInput(deps, mr, results.failedJobs, analysed, history, repo),
        config.E2E_EFFORT,
      );
      triage = out.triage;
      // After a fallback, name the provider too: the model alone may not say who answered.
      model = out.fallbacks?.length && out.provider ? `${out.provider}/${out.model}` : out.model;
      log.info(
        { project: mr.project_id, mr: mr.iid, pipelineId, failures: analysed.length, provider: out.provider ?? deps.ai.e2e.provider, model: out.model, fallbacks: out.fallbacks, tokens: out.usage },
        "e2e failures analysed",
      );
    } catch (e) {
      // The results are still worth posting without the analysis.
      log.error({ err: e, pipelineId }, "e2e failure analysis failed");
      triageNote = `Failure analysis unavailable: ${(e as Error).message.slice(0, 200)}`;
    }
  } else if (analysed.length) {
    triageNote = "Failure analysis is off for this repository (`e2e.explain_failures: false`).";
  }
  if (results.failures.length > analysed.length && triage) {
    triageNote = `Only the first ${analysed.length} failures were analysed (E2E_MAX_FAILURES).`;
  }

  const body = renderE2eReport({
    pipeline,
    results,
    triage,
    triageNote,
    analysedIds: new Set(analysed.map((f) => f.id)),
    history,
    passedAfterRetry,
    botUsername: deps.botUsername,
    model,
    configWarning: warning,
  });
  await upsertBotNote(gitlab, mr, deps.botUsername, MARKERS.e2e, body);
  markDone();
  log.info({ project: mr.project_id, mr: mr.iid, pipelineId, failures: results.failures.length }, "e2e report posted");
  return undefined;
}

async function triageInput(
  deps: BotDeps,
  mr: MergeRequest,
  failedJobs: CiJob[],
  failures: ReturnType<typeof collectResults>["failures"],
  history: ReturnType<typeof historyFor>,
  repo: RepoConfig,
) {
  const { gitlab, config } = deps;
  const logs = await Promise.all(
    failedJobs.slice(0, MAX_LOGS).map(async (j) => ({
      jobName: j.name,
      log: cleanJobLog(await gitlab.getJobLog(mr.project_id, j.id).catch(() => "(log unavailable)"), config.E2E_MAX_LOG_CHARS),
    })),
  );
  const diffs = await gitlab.listMergeRequestDiffs(mr.project_id, mr.iid);
  const { files } = selectDiffs(diffs, [...DEFAULT_IGNORE, ...repo.review.ignore], config.E2E_MAX_DIFF_CHARS);
  return {
    mr,
    failures,
    history,
    logs,
    diffs: files,
    changedFiles: diffs.map((d) => d.new_path || d.old_path),
    teamContext: repo.e2e.instructions,
  };
}

/** A pipeline is waiting on manual jobs: start its e2e jobs if the repository opted in. */
export async function runE2ePlay(job: Job, deps: BotDeps): Promise<string | undefined> {
  const { gitlab } = deps;
  const { pipelineId } = parsePayload<PipelinePayload>(job.payload);
  if (!pipelineId) return "no pipeline id";
  const pipeline = await gitlab.getPipeline(job.project_id, pipelineId);
  const mr = await findMergeRequest(deps, job, pipeline);
  if (!mr) return "no open MR for this pipeline";
  if (mr.sha !== pipeline.sha) return "pipeline is for an older commit";
  const { config: repo } = await repoConfigFor(deps, job.project_id, mr.target_branch);
  if (!repo.e2e.enabled || !repo.e2e.run_manual_jobs) return "run_manual_jobs is off";

  const isE2e = e2eMatcher(repo.e2e.jobs);
  const manual = (await gitlab.listPipelineJobs(job.project_id, pipelineId)).filter((j) => j.status === "manual" && isE2e(j.name));
  for (const j of manual) await gitlab.playJob(job.project_id, j.id);
  if (!manual.length) return "no manual e2e jobs ready";
  deps.log.info({ project: job.project_id, mr: mr.iid, pipelineId, jobs: manual.map((j) => j.name) }, "started manual e2e jobs");
  return undefined;
}

/** "@bot retest": rerun the MR's e2e jobs, or start a pipeline if there's none to rerun. */
export async function runE2eRun(job: Job, deps: BotDeps): Promise<string | undefined> {
  const { gitlab } = deps;
  const requestedBy = parsePayload<{ requestedBy: string }>(job.payload).requestedBy;
  const mr = await gitlab.getMergeRequest(job.project_id, job.mr_iid);
  if (mr.state !== "opened") return `MR is ${mr.state}`;
  const { config: repo } = await repoConfigFor(deps, job.project_id, mr.target_branch);
  const who = requestedBy ? `@${requestedBy} ` : "";
  const reply = (text: string) => gitlab.createNote(mr.project_id, mr.iid, `${who}${text}`);

  const head = mr.head_pipeline;
  if (!head || head.sha !== mr.sha) {
    const p = await gitlab.createMergeRequestPipeline(mr.project_id, mr.iid).catch((e: unknown) => e);
    if (p instanceof GitLabError) {
      await reply(`🔁 Couldn't start a pipeline: GitLab answered ${p.status}. The project's CI may not define merge request pipelines.`);
      return "could not create pipeline";
    }
    if (p instanceof Error) throw p;
    await reply(`🔁 Started [pipeline #${(p as Pipeline).id}](${(p as Pipeline).web_url}). I'll post the e2e results when it finishes.`);
    return undefined;
  }

  const isE2e = e2eMatcher(repo.e2e.jobs);
  const e2eJobs = (await gitlab.listPipelineJobs(mr.project_id, head.id)).filter((j) => isE2e(j.name));
  if (e2eJobs.length === 0) {
    await reply(`🔁 [Pipeline #${head.id}](${head.web_url}) has no e2e jobs (matching ${repo.e2e.jobs.map((g) => `\`${g}\``).join(", ")}). Set \`e2e.jobs\` in \`.gitlab-bot.yml\` if your job names differ.`);
    return "no e2e jobs";
  }
  if (e2eJobs.some((j) => ["running", "pending", "created", "preparing", "waiting_for_resource"].includes(j.status))) {
    await reply(`⏳ E2E jobs are already running in [pipeline #${head.id}](${head.web_url}).`);
    return "already running";
  }

  const manual = e2eJobs.filter((j) => j.status === "manual");
  const failed = e2eJobs.filter((j) => j.status === "failed" || j.status === "canceled");
  const toRetry = failed.length ? failed : e2eJobs.filter((j) => j.status === "success");

  const started: string[] = [];
  const errors: string[] = [];
  for (const j of manual) await gitlab.playJob(mr.project_id, j.id).then(() => started.push(j.name), (e) => errors.push(`${j.name}: ${(e as Error).message.slice(0, 120)}`));
  for (const j of toRetry) await gitlab.retryJob(mr.project_id, j.id).then(() => started.push(j.name), (e) => errors.push(`${j.name}: ${(e as Error).message.slice(0, 120)}`));

  const lines = [];
  if (started.length) lines.push(`🔁 Rerunning ${started.map((n) => `\`${n}\``).join(", ")} in [pipeline #${head.id}](${head.web_url}). I'll update the e2e report when they finish.`);
  if (errors.length) lines.push(`⚠️ Couldn't start: ${errors.join("; ")}`);
  if (!lines.length) lines.push(`Nothing to rerun in [pipeline #${head.id}](${head.web_url}).`);
  await reply(lines.join("\n\n"));
  return started.length ? undefined : "nothing started";
}
