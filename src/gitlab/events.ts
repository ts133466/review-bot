/**
 * Turns GitLab webhook payloads into bot jobs. Pure functions, so they're easy to test.
 * Payload reference: https://docs.gitlab.com/user/project/integrations/webhook_events/
 */
import type { EnqueueInput } from "../queue.js";

export interface MergeRequestHook {
  object_kind: "merge_request";
  user?: { username: string };
  project: { id: number };
  object_attributes: {
    iid: number;
    action?: string; // open | reopen | update | close | merge | approved | ...
    oldrev?: string; // present only when the update pushed new commits
    target_branch?: string;
    draft?: boolean;
    state?: string;
    last_commit?: { id: string };
  };
  changes?: {
    draft?: { previous: boolean; current: boolean };
    target_branch?: { previous: string; current: string };
  };
}

export interface NoteHook {
  object_kind: "note";
  user: { username: string };
  project: { id: number };
  object_attributes: { id: number; note: string; noteable_type: string; system?: boolean };
  merge_request?: { iid: number; last_commit?: { id: string } };
}

export interface PipelineHook {
  object_kind: "pipeline";
  user?: { username: string };
  project: { id: number; default_branch?: string };
  object_attributes: {
    id: number;
    ref: string;
    sha: string;
    status: string;
    source?: string;
    finished_at?: string | null;
  };
  merge_request?: { iid: number } | null;
  builds?: { id: number; name: string; status: string }[];
}

export interface TagPushHook {
  object_kind: "tag_push";
  ref: string; // refs/tags/v1.2.0
  after: string; // all zeros when the tag was deleted
  checkout_sha?: string | null;
  project: { id: number };
}

export type Hook = MergeRequestHook | NoteHook | PipelineHook | TagPushHook | { object_kind: string };

const FINISHED = new Set(["success", "failed", "canceled"]);
const DELETED_SHA = /^0+$/;

/** MR pipelines run on refs like refs/merge-requests/12/head (or /merge, /train). */
export function mrIidFromRef(ref: string): number | null {
  const m = ref.match(/^refs\/merge-requests\/(\d+)\//);
  return m ? Number(m[1]) : null;
}

export type Command = "review" | "retest" | "changelog";
const COMMANDS: Record<string, Command> = { review: "review", retest: "retest", e2e: "retest", changelog: "changelog" };

export interface RouteOptions {
  botUsername: string;
  reviewDrafts: boolean;
}

export type RouteResult = { jobs: EnqueueInput[] } | { ignored: string };

/**
 * Commands a user can write in an MR comment, as "@<bot> <command> [text]" or "/bot <command> [text]":
 *   review             - run the AI review again
 *   retest | e2e       - rerun the MR's e2e tests
 *   changelog <text>   - replace the release-note entry ("changelog skip" leaves the MR out)
 */
export function parseCommandWithArgs(note: string, botUsername: string): { cmd: Command; args: string } | null {
  const mention = new RegExp(`(?:^|\\s)(?:@${escapeRe(botUsername)}|/bot)\\s+(\\w+)([^\\n]*)`, "i");
  const m = note.match(mention);
  if (!m) return null;
  const cmd = COMMANDS[m[1]!.toLowerCase()];
  return cmd ? { cmd, args: m[2]!.trim().slice(0, 500) } : null;
}

export function parseCommand(note: string, botUsername: string): Command | null {
  return parseCommandWithArgs(note, botUsername)?.cmd ?? null;
}

/** The job a comment command asks for. `noteId` makes every comment its own job. */
export function commandJob(
  parsed: { cmd: Command; args: string },
  projectId: number,
  mrIid: number,
  headSha: string | null,
  noteId: number,
  requestedBy: string,
): EnqueueInput {
  const kind = parsed.cmd === "review" ? "review" : parsed.cmd === "retest" ? "e2e_run" : "changelog_edit";
  return {
    kind,
    projectId,
    mrIid,
    headSha,
    // A manual request always runs, even if this SHA was already handled.
    dedupeSuffix: `note-${noteId}`,
    payload: { requestedBy, manual: true, args: parsed.args },
  };
}

export function routeHook(hook: Hook, opts: RouteOptions): RouteResult {
  if (hook.object_kind === "merge_request") {
    const h = hook as MergeRequestHook;
    const a = h.object_attributes;
    const sha = a.last_commit?.id ?? null;

    if (a.action === "merge") {
      return { jobs: [{ kind: "postmerge_mr", projectId: h.project.id, mrIid: a.iid }] };
    }
    if (h.user?.username === opts.botUsername) return { ignored: "event caused by the bot itself" };

    const becameReady = h.changes?.draft?.previous === true && h.changes.draft.current === false;
    const newCommits = a.action === "update" && !!a.oldrev;
    const target = h.changes?.target_branch;
    const retargeted = a.action === "update" && target && target.previous !== target.current;
    const wanted = a.action === "open" || a.action === "reopen" || newCommits || becameReady || retargeted;
    if (!wanted) return { ignored: `merge_request action '${a.action}' needs no review` };
    if (a.draft && !opts.reviewDrafts) return { ignored: "draft MR (REVIEW_DRAFTS=false)" };

    return {
      jobs: [{
        kind: "review", projectId: h.project.id, mrIid: a.iid, headSha: sha,
        targetBranch: a.target_branch ?? target?.current,
        previousTargetBranch: retargeted ? target.previous : undefined,
      }],
    };
  }

  if (hook.object_kind === "note") {
    const h = hook as NoteHook;
    if (h.object_attributes.noteable_type !== "MergeRequest" || !h.merge_request) return { ignored: "not an MR comment" };
    if (h.object_attributes.system) return { ignored: "system note" };
    if (h.user.username === opts.botUsername) return { ignored: "comment by the bot itself" };
    const parsed = parseCommandWithArgs(h.object_attributes.note, opts.botUsername);
    if (!parsed) return { ignored: "no bot command in comment" };
    return {
      jobs: [
        commandJob(parsed, h.project.id, h.merge_request.iid, h.merge_request.last_commit?.id ?? null, h.object_attributes.id, h.user.username),
      ],
    };
  }

  if (hook.object_kind === "pipeline") {
    const h = hook as PipelineHook;
    return pipelineJobs(h.project.id, h.project.default_branch, {
      id: h.object_attributes.id,
      ref: h.object_attributes.ref,
      sha: h.object_attributes.sha,
      status: h.object_attributes.status,
      finishedAt: h.object_attributes.finished_at,
      mrIid: h.merge_request?.iid,
      manualBuildIds: (h.builds ?? []).filter((b) => b.status === "manual").map((b) => b.id),
    });
  }

  if (hook.object_kind === "tag_push") {
    const h = hook as TagPushHook;
    if (DELETED_SHA.test(h.after)) return { ignored: "tag deleted" };
    const tag = h.ref.replace(/^refs\/tags\//, "");
    return {
      jobs: [{ kind: "release_notes", projectId: h.project.id, mrIid: 0, headSha: h.checkout_sha ?? h.after, dedupeSuffix: tag, payload: { tag } }],
    };
  }

  return { ignored: `event '${hook.object_kind}' not handled` };
}

export interface PipelineFacts {
  id: number;
  ref: string;
  sha: string;
  status: string;
  finishedAt?: string | null;
  mrIid?: number | null;
  /** Ids of jobs waiting to be started by hand (webhook only; the poller passes a timestamp instead). */
  manualBuildIds?: number[];
  manualKey?: string;
}

/** Shared by the webhook and the poller, so both produce identical job keys and never double-queue. */
export function pipelineJobs(projectId: number, defaultBranch: string | undefined, p: PipelineFacts): RouteResult {
  const mrIid = p.mrIid ?? mrIidFromRef(p.ref) ?? 0;
  const payload = { pipelineId: p.id, ref: p.ref };

  if (FINISHED.has(p.status)) {
    // Retrying a job finishes the same pipeline again, so the finish time is part of the key.
    const key = `p${p.id}:${p.finishedAt ?? p.status}`;
    const jobs: EnqueueInput[] = [{ kind: "e2e_report", projectId, mrIid, headSha: p.sha, dedupeSuffix: key, payload }];
    if (defaultBranch && p.ref === defaultBranch) {
      jobs.push({ kind: "postmerge_pipeline", projectId, mrIid: 0, headSha: p.sha, dedupeSuffix: key, payload });
    }
    return { jobs };
  }

  const manualKey = p.manualBuildIds?.length ? p.manualBuildIds.join(",") : p.manualKey;
  if ((p.status === "manual" || p.manualBuildIds?.length) && manualKey && p.ref !== defaultBranch) {
    return { jobs: [{ kind: "e2e_play", projectId, mrIid, headSha: p.sha, dedupeSuffix: `p${p.id}:manual:${manualKey}`, payload }] };
  }
  return { ignored: `pipeline ${p.status}` };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
