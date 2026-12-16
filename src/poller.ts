/**
 * Polling mode: finds new MR activity through the API instead of webhooks.
 *
 * Use it when GitLab can't reach the VM (webhooks to internal addresses are blocked
 * until an admin allows them), or alongside webhooks as a safety net for missed
 * deliveries. Both sources share the same automatic review queue.
 */
import type { FastifyBaseLogger } from "fastify";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "./config.js";
import type { DB } from "./db.js";
import { commandJob, parseCommandWithArgs, pipelineJobs } from "./gitlab/events.js";
import type { GitLabClient, MergeRequest } from "./gitlab/client.js";
import { allowsJob, type Queue } from "./queue.js";

/** Re-read a little before the cursor so MRs updated during the last poll aren't missed. */
const OVERLAP_MS = 2 * 60_000;

export class Poller {
  private controller?: AbortController;
  private done?: Promise<void>;
  private projects = new Map<string, { id: number; defaultBranch: string }>();

  constructor(
    private config: Config,
    private db: DB,
    private gitlab: GitLabClient,
    private queue: Queue,
    private botUsername: string,
    private log: FastifyBaseLogger,
  ) {}

  start(): void {
    if (this.config.POLL_PROJECTS.length === 0 || this.controller) return;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.log.info({ projects: this.config.POLL_PROJECTS }, "poller started");
    this.done = (async () => {
      while (!signal.aborted) {
        for (const key of this.config.POLL_PROJECTS) {
          if (signal.aborted) break;
          await this.pollProject(key).catch((err) => this.log.error({ err, project: key }, "poll failed"));
        }
        if (signal.aborted) break;
        await sleep(this.config.POLL_INTERVAL_SECONDS * 1000, undefined, { signal }).catch((err) => {
          if (!signal.aborted) throw err;
        });
      }
    })();
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    await this.done;
    this.controller = undefined;
  }

  async pollProject(key: string): Promise<void> {
    let project = this.projects.get(key);
    if (!project) {
      const id = await this.gitlab.getProjectId(/^\d+$/.test(key) ? Number(key) : key);
      if (!allowsJob(this.config, id, "review")) {
        this.log.warn({ project: id }, "polling blocked by host policy");
        return;
      }
      project = { id, defaultBranch: this.config.BOT_REVIEW_ONLY ? "" : (await this.gitlab.getProject(id)).default_branch };
      this.projects.set(key, project);
    }
    const projectId = project.id;

    const last = this.cursor(key);
    const firstRun = !last;
    const startedAt = new Date();
    const since = last ? new Date(last.getTime() - OVERLAP_MS) : undefined;

    const mrs = await this.gitlab.listOpenMergeRequests(projectId, since?.toISOString());
    for (const mr of mrs) {
      await this.checkMergeRequest(mr, firstRun && !this.config.POLL_BACKFILL, since);
    }

    // Merged MRs: post-merge work, and comment commands ("@bot changelog ...") on them.
    if (since && !this.config.BOT_REVIEW_ONLY) {
      for (const mr of await this.gitlab.listMergedMergeRequests(projectId, null, since.toISOString())) {
        if (mr.merged_at && new Date(mr.merged_at) >= since) {
          this.queue.enqueue({ kind: "postmerge_mr", projectId, mrIid: mr.iid });
        }
        await this.scanCommands(mr, since);
      }
    }

    this.saveCursor(key, startedAt);
    if (this.config.BOT_REVIEW_ONLY) return;
    await this.pollPipelines(key, projectId, project.defaultBranch);
    await this.pollTags(projectId);
  }

  private cursor(key: string): Date | undefined {
    const row = this.db.prepare(`SELECT updated_after FROM poll_cursor WHERE project_key = ?`).get(key) as
      | { updated_after: string }
      | undefined;
    return row ? new Date(row.updated_after) : undefined;
  }

  private saveCursor(key: string, at: Date): void {
    this.db
      .prepare(`INSERT INTO poll_cursor (project_key, updated_after) VALUES (?, ?)
                ON CONFLICT(project_key) DO UPDATE SET updated_after = excluded.updated_after`)
      .run(key, at.toISOString());
  }

  /**
   * Finished pipelines -> e2e reports (+ post-merge report on the default branch);
   * pipelines waiting on manual jobs -> e2e_play. Old pipelines are never reported on the first run.
   */
  async pollPipelines(key: string, projectId: number, defaultBranch: string): Promise<void> {
    const cursorKey = `pipelines:${key}`;
    const last = this.cursor(cursorKey);
    const startedAt = new Date();
    if (last) {
      const since = new Date(last.getTime() - OVERLAP_MS);
      for (const p of await this.gitlab.listPipelines(projectId, since.toISOString())) {
        const finished = p.status === "success" || p.status === "failed" || p.status === "canceled";
        // The finish time is part of the job key; fetch it so webhook and poller produce the same key.
        const finishedAt = finished ? (await this.gitlab.getPipeline(projectId, p.id)).finished_at : undefined;
        const result = pipelineJobs(projectId, defaultBranch, {
          id: p.id, ref: p.ref, sha: p.sha, status: p.status, finishedAt, manualKey: p.updated_at,
        });
        if ("jobs" in result) this.db.transaction(() => {
          for (const job of result.jobs) this.queue.enqueue(job);
        })();
      }
    }
    this.saveCursor(cursorKey, startedAt);
  }

  /** New or moved tags -> release notes. Tags that exist when polling starts are only recorded. */
  async pollTags(projectId: number): Promise<void> {
    const known = new Map(
      (this.db.prepare(`SELECT name, commit_id FROM poll_tags WHERE project_id = ?`).all(projectId) as { name: string; commit_id: string }[]).map(
        (r) => [r.name, r.commit_id],
      ),
    );
    const firstRun = known.size === 0 && !this.cursor(`tags:${projectId}`);
    const save = this.db.prepare(
      `INSERT INTO poll_tags (project_id, name, commit_id) VALUES (?, ?, ?)
       ON CONFLICT(project_id, name) DO UPDATE SET commit_id = excluded.commit_id`,
    );
    const tags = await this.gitlab.listTags(projectId);
    this.db.transaction(() => {
      for (const t of tags) {
        if (!firstRun && known.get(t.name) !== t.commit.id) {
          this.queue.enqueue({ kind: "release_notes", projectId, mrIid: 0, headSha: t.commit.id, dedupeSuffix: t.name, payload: { tag: t.name } });
        }
        save.run(projectId, t.name, t.commit.id);
      }
      this.saveCursor(`tags:${projectId}`, new Date());
    })();
  }

  private async checkMergeRequest(mr: MergeRequest, baselineOnly: boolean, since?: Date): Promise<void> {
    const reviewable = !mr.draft || this.config.REVIEW_DRAFTS;
    // Draft flag is part of the state, so "marked as ready" counts as a change.
    const state = `${mr.sha}${reviewable ? "" : ":draft"}`;
    const queued = this.db.transaction(() => {
      const prev = this.db
        .prepare(`SELECT head_sha, target_branch FROM poll_state WHERE project_id = ? AND mr_iid = ?`)
        .get(mr.project_id, mr.iid) as { head_sha: string; target_branch: string | null } | undefined;

      this.db
        .prepare(`INSERT INTO poll_state (project_id, mr_iid, head_sha, target_branch) VALUES (?, ?, ?, ?)
                  ON CONFLICT(project_id, mr_iid) DO UPDATE SET head_sha = excluded.head_sha, target_branch = excluded.target_branch`)
        .run(mr.project_id, mr.iid, state, mr.target_branch);

      if (baselineOnly || !reviewable) return false;
      // Closed MRs disappear from the open list. On a same-SHA reopen we
      // can still resume an earlier skipped job, without backfilling old MRs.
      const retargeted = !!prev?.target_branch && prev.target_branch !== mr.target_branch;
      return this.queue.enqueue({
        kind: "review", projectId: mr.project_id, mrIid: mr.iid, headSha: mr.sha,
        targetBranch: mr.target_branch, previousTargetBranch: prev?.target_branch ?? undefined,
        resumeOnly: prev?.head_sha === state && !retargeted,
      });
    })();
    if (queued) this.log.info({ project: mr.project_id, mr: mr.iid, sha: mr.sha }, "poller queued review");
    if (!baselineOnly && since) await this.scanCommands(mr, since);
  }

  /** Comment commands ("@bot review", "@bot retest", "@bot changelog ..."), only in comments newer than the last poll. */
  private async scanCommands(mr: MergeRequest, since: Date): Promise<void> {
    const notes = await this.gitlab.listNotes(mr.project_id, mr.iid);
    for (const n of notes) {
      if (n.system || n.author.username === this.botUsername) continue;
      if (!n.created_at || new Date(n.created_at) < since) continue;
      const parsed = parseCommandWithArgs(n.body, this.botUsername);
      if (parsed) this.queue.enqueue(commandJob(parsed, mr.project_id, mr.iid, mr.sha, n.id, n.author.username));
    }
  }
}
