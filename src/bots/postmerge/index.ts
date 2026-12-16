import picomatch from "picomatch";
import type { MergeRequest, Pipeline } from "../../gitlab/client.js";
import type { Job } from "../../queue.js";
import { loadRepoConfig, type RepoConfig } from "../../repoConfig.js";
import { DEFAULT_IGNORE, selectDiffs } from "../review/diff.js";
import { MARKERS, parsePayload, upsertBotNote, type BotDeps } from "../shared.js";
import { categoryFromMr, parseManualEntry, titleAsEntry, writeEntryWithAi } from "./changelog.js";
import { refSlug, renderPostMergeNote, renderReleaseNotes, type ReleaseItem } from "./render.js";
import { findMergedBySha, getMerged, saveMerged, type MergedMr, type PipelineResult } from "./store.js";

const FINISHED = new Set(["success", "failed", "canceled"]);
const CHANGELOG_DIFF_CHARS = 60_000;

const mrShas = (mr: MergeRequest) => [mr.merge_commit_sha, mr.squash_commit_sha, mr.sha].filter((s): s is string => !!s);

function blankRecord(mr: MergeRequest): MergedMr {
  return {
    projectId: mr.project_id, mrIid: mr.iid, title: mr.title, author: mr.author.username, webUrl: mr.web_url,
    targetBranch: mr.target_branch, mergedAt: mr.merged_at ?? null, shas: mrShas(mr), category: null, entry: null,
    userFacing: true, breakingNote: null, entrySource: null, pipeline: null, cleanup: null, releasedIn: null,
  };
}

async function postNote(deps: BotDeps, m: MergedMr, repo: RepoConfig): Promise<void> {
  const project = await deps.gitlab.getProject(m.projectId);
  await upsertBotNote(
    deps.gitlab,
    { project_id: m.projectId, iid: m.mrIid },
    deps.botUsername,
    MARKERS.postMerge,
    renderPostMergeNote(m, {
      botUsername: deps.botUsername,
      changelog: repo.post_merge.changelog,
      // Only default-branch pipelines are followed; don't promise a result for other target branches.
      pipelineReport: repo.post_merge.pipeline_report && m.targetBranch === project.default_branch,
      releaseUrl: m.releasedIn ? `${project.web_url}/-/releases/${encodeURIComponent(m.releasedIn)}` : null,
    }),
  );
}

async function pipelineResult(deps: BotDeps, projectId: number, p: Pipeline): Promise<PipelineResult> {
  const [jobs, deployments] = await Promise.all([
    deps.gitlab.listPipelineJobs(projectId, p.id),
    deps.gitlab.listRecentDeployments(projectId).catch(() => []),
  ]);
  return {
    id: p.id,
    status: p.status,
    webUrl: p.web_url,
    failedJobs: jobs.filter((j) => j.status === "failed" && !j.allow_failure).map((j) => ({ name: j.name, url: j.web_url })),
    deployments: deployments
      .filter((d) => d.deployable?.pipeline?.id === p.id)
      .map((d) => ({ environment: d.environment.name, url: d.environment.external_url ?? null, status: d.status })),
  };
}

/** An MR was merged: write its release-note entry, clean up its environments, comment. */
export async function runPostMergeMr(job: Job, deps: BotDeps): Promise<string | undefined> {
  const { gitlab, db, config, log } = deps;
  const mr = await gitlab.getMergeRequest(job.project_id, job.mr_iid);
  if (mr.state !== "merged") return `MR is ${mr.state}`;
  const { config: repo } = await loadRepoConfig(gitlab, mr.project_id, mr.target_branch);
  if (!repo.post_merge.enabled) return "post_merge disabled in .gitlab-bot.yml";

  const prev = getMerged(db, mr.project_id, mr.iid);
  const m: MergedMr = { ...blankRecord(mr), ...(prev ? pick(prev) : {}) };

  // Release-note entry, unless someone already set one by hand ("@bot changelog ...").
  if (repo.post_merge.changelog && !m.entry && m.entrySource !== "skip") {
    try {
      const diffs = await gitlab.listMergeRequestDiffs(mr.project_id, mr.iid);
      const { files } = selectDiffs(diffs, [...DEFAULT_IGNORE, ...repo.review.ignore], CHANGELOG_DIFF_CHARS);
      const e = await writeEntryWithAi(deps.ai.changelog, mr, files, repo.post_merge.instructions, config.CHANGELOG_EFFORT);
      Object.assign(m, { entry: e.entry, category: e.category, userFacing: e.user_facing, breakingNote: e.breaking_change, entrySource: "ai" });
    } catch (e) {
      log.warn({ err: e, mr: mr.iid }, "AI release-note entry failed; using the MR title");
      Object.assign(m, { entry: titleAsEntry(mr.title), category: categoryFromMr(mr.labels ?? [], mr.title), entrySource: "title" });
    }
  }

  // Stop the MR's review environments.
  if (repo.post_merge.stop_environments.length && !prev?.cleanup) {
    const cleanup = { stopped: [] as string[], errors: [] as string[] };
    for (const template of repo.post_merge.stop_environments) {
      const name = template.replaceAll("{slug}", refSlug(mr.source_branch)).replaceAll("{branch}", mr.source_branch);
      try {
        const env = await gitlab.findEnvironment(mr.project_id, name);
        if (env && env.state !== "stopped") {
          await gitlab.stopEnvironment(mr.project_id, env.id);
          cleanup.stopped.push(name);
        }
      } catch (e) {
        cleanup.errors.push(`couldn't stop \`${name}\` (${(e as Error).message.slice(0, 100)})`);
      }
    }
    m.cleanup = cleanup;
  }

  // The target-branch pipeline may already have finished before this job ran.
  if (repo.post_merge.pipeline_report && !m.pipeline) {
    for (const sha of m.shas) {
      const done = (await gitlab.listPipelinesForCommit(mr.project_id, sha, mr.target_branch)).find((p) => FINISHED.has(p.status));
      if (done) {
        m.pipeline = await pipelineResult(deps, mr.project_id, done);
        break;
      }
    }
  }

  saveMerged(db, m);
  await postNote(deps, m, repo);
  log.info({ project: mr.project_id, mr: mr.iid, entry: m.entrySource }, "post-merge note posted");
  return undefined;
}

/** Fields worth keeping from an earlier run or a manual "@bot changelog" before the merge. */
function pick(p: MergedMr): Partial<MergedMr> {
  const keep: Partial<MergedMr> = { pipeline: p.pipeline, cleanup: p.cleanup, releasedIn: p.releasedIn };
  if (p.entrySource) {
    Object.assign(keep, { entry: p.entry, category: p.category, userFacing: p.userFacing, breakingNote: p.breakingNote, entrySource: p.entrySource });
  }
  return keep;
}

/** A pipeline on the default branch finished: report it on the MR(s) whose merge it built. */
export async function runPostMergePipeline(job: Job, deps: BotDeps): Promise<string | undefined> {
  const { gitlab, db } = deps;
  const { pipelineId } = parsePayload<{ pipelineId: number }>(job.payload);
  if (!pipelineId) return "no pipeline id";
  const pipeline = await gitlab.getPipeline(job.project_id, pipelineId);
  if (!FINISHED.has(pipeline.status)) return `pipeline is ${pipeline.status}`;

  const merged = findMergedBySha(db, job.project_id, pipeline.sha);
  if (!merged.length) return "no merged MR tracked for this commit";

  for (const m of merged) {
    const { config: repo } = await loadRepoConfig(gitlab, job.project_id, m.targetBranch);
    if (!repo.post_merge.enabled || !repo.post_merge.pipeline_report) continue;
    const wasFailing = m.pipeline?.status === "failed" && m.pipeline.id === pipeline.id;
    m.pipeline = await pipelineResult(deps, job.project_id, pipeline);
    saveMerged(db, m);
    await postNote(deps, m, repo);
    // Editing a comment doesn't notify anyone, so a broken target branch gets its own comment, once per pipeline.
    if (pipeline.status === "failed" && !wasFailing) {
      const jobs = m.pipeline.failedJobs.map((j) => `[${j.name}](${j.url})`).join(", ");
      await gitlab.createNote(
        job.project_id,
        m.mrIid,
        `@${m.author} ❌ The pipeline on \`${m.targetBranch}\` failed after this merge: [#${pipeline.id}](${pipeline.web_url})${jobs ? ` (${jobs})` : ""}. It may or may not be caused by this MR.`,
      );
    }
  }
  return undefined;
}

/** "@bot changelog <text>" / "@bot changelog skip": set the MR's release-note entry by hand. */
export async function runChangelogEdit(job: Job, deps: BotDeps): Promise<string | undefined> {
  const { gitlab, db } = deps;
  const { args = "", requestedBy } = parsePayload<{ args: string; requestedBy: string }>(job.payload);
  const mr = await gitlab.getMergeRequest(job.project_id, job.mr_iid);
  const { config: repo } = await loadRepoConfig(gitlab, mr.project_id, mr.target_branch);
  if (!repo.post_merge.enabled) return "post_merge disabled in .gitlab-bot.yml";
  if (!repo.post_merge.changelog) return "post_merge.changelog disabled in .gitlab-bot.yml";
  const who = requestedBy ? `@${requestedBy} ` : "";

  if (!args) {
    await gitlab.createNote(mr.project_id, mr.iid, `${who}Usage: \`@${deps.botUsername} changelog <text>\`, \`@${deps.botUsername} changelog fix: <text>\` or \`@${deps.botUsername} changelog skip\`.`);
    return "no text given";
  }

  const m: MergedMr = getMerged(db, mr.project_id, mr.iid) ?? blankRecord(mr);
  if (args.toLowerCase() === "skip") {
    Object.assign(m, { entry: null, entrySource: "skip", breakingNote: null });
  } else {
    const { category, entry } = parseManualEntry(args);
    Object.assign(m, {
      entry,
      category: category ?? m.category ?? categoryFromMr(mr.labels ?? [], mr.title),
      userFacing: (category ?? m.category) !== "internal",
      entrySource: "manual",
    });
  }
  saveMerged(db, m);

  if (mr.state === "merged") {
    await postNote(deps, m, repo);
    if (m.releasedIn) {
      await gitlab.createNote(mr.project_id, mr.iid, `${who}Saved, but ${m.releasedIn} is already released: edit its release notes in GitLab to change them there.`);
    }
  } else {
    await gitlab.createNote(
      mr.project_id,
      mr.iid,
      m.entrySource === "skip" ? `${who}📝 This MR will be left out of release notes.` : `${who}📝 Release note saved for when this MR is merged:\n> ${m.entry}`,
    );
  }
  return undefined;
}

/** A tag was pushed: create or update its GitLab Release with notes from the MRs merged since the previous tag. */
export async function runReleaseNotes(job: Job, deps: BotDeps): Promise<string | undefined> {
  const { gitlab, db, log } = deps;
  const { tag } = parsePayload<{ tag: string }>(job.payload);
  if (!tag) return "no tag";
  const project = await gitlab.getProject(job.project_id);
  const { config: repo } = await loadRepoConfig(gitlab, job.project_id, project.default_branch);
  if (!repo.release_notes.enabled) return "release_notes disabled in .gitlab-bot.yml";
  const isReleaseTag = picomatch(repo.release_notes.tags);
  if (!isReleaseTag(tag)) return `tag ${tag} doesn't match release_notes.tags`;

  const tags = await gitlab.listTags(job.project_id);
  const current = tags.find((t) => t.name === tag);
  if (!current) return "tag no longer exists";
  const currentDate = new Date(current.commit.committed_date);
  const previous = tags.find(
    (t) => t.name !== tag && isReleaseTag(t.name) && t.commit.id !== current.commit.id && new Date(t.commit.committed_date) <= currentDate,
  );

  // Which merged MRs are in this release: their commits are between the previous tag and this one.
  const inRange = previous ? new Set(await gitlab.compareCommits(job.project_id, previous.name, tag)) : null;
  const since = previous ? new Date(new Date(previous.commit.committed_date).getTime() - 86_400_000) : new Date(Date.now() - 90 * 86_400_000);
  const candidates = await gitlab.listMergedMergeRequests(job.project_id, project.default_branch, since.toISOString());
  const included = candidates.filter((mr) => {
    if (inRange) return mrShas(mr).some((s) => inRange.has(s));
    // First release: everything merged before the tag that no earlier release claimed.
    return !!mr.merged_at && new Date(mr.merged_at) <= currentDate && !getMerged(db, mr.project_id, mr.iid)?.releasedIn;
  });

  const items: ReleaseItem[] = [];
  for (const mr of included) {
    const m = getMerged(db, mr.project_id, mr.iid);
    if (m?.entrySource === "skip") continue;
    items.push({
      iid: mr.iid,
      webUrl: mr.web_url,
      author: mr.author.username,
      category: m?.category ?? categoryFromMr(mr.labels ?? [], mr.title),
      entry: m?.entry ?? titleAsEntry(mr.title),
      userFacing: m ? m.userFacing : true,
      breakingNote: m?.breakingNote ?? null,
    });
  }
  items.sort((a, b) => a.iid - b.iid);

  const body = renderReleaseNotes(tag, previous?.name ?? null, items);
  const existing = await gitlab.getRelease(job.project_id, tag);
  if (existing) {
    const desc = existing.description ?? "";
    if (desc.trim() && !desc.includes(MARKERS.release)) return "release notes were written by a person; left as they are";
    await gitlab.updateRelease(job.project_id, tag, body);
  } else {
    await gitlab.createRelease(job.project_id, tag, tag, body);
  }

  // Tell each tracked MR which release it shipped in.
  for (const mr of included.slice(0, 50)) {
    const m = getMerged(db, mr.project_id, mr.iid);
    if (!m || m.releasedIn === tag) continue;
    m.releasedIn = tag;
    saveMerged(db, m);
    const { config: mrRepo } = await loadRepoConfig(gitlab, mr.project_id, m.targetBranch);
    if (!mrRepo.post_merge.enabled) continue;
    await postNote(deps, m, mrRepo).catch((e) => log.warn({ err: e, mr: mr.iid }, "could not update post-merge note"));
  }
  log.info({ project: job.project_id, tag, previous: previous?.name, mrs: items.length }, "release notes published");
  return undefined;
}
