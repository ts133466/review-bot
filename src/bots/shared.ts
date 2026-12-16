import type { FastifyBaseLogger } from "fastify";
import type { AiClients } from "../ai/index.js";
import type { Config } from "../config.js";
import type { DB } from "../db.js";
import type { GitLabClient, MergeRequest } from "../gitlab/client.js";

export interface BotDeps {
  config: Config;
  db: DB;
  gitlab: GitLabClient;
  /** The AI provider for each task (review, e2e, changelog). */
  ai: AiClients;
  botUsername: string;
  log: FastifyBaseLogger;
}

/** Hidden markers that let the bot find and update its own comments. */
export const MARKERS = {
  review: "<!-- gitlab-bots:review-summary -->",
  e2e: "<!-- gitlab-bots:e2e-report -->",
  postMerge: "<!-- gitlab-bots:post-merge -->",
  /** In a GitLab Release description: the bot may keep it updated. Removing it hands the text over to people. */
  release: "<!-- gitlab-bots:release-notes -->",
} as const;

/** Creates the bot's comment with this marker on the MR, or edits it if it already exists. */
export async function upsertBotNote(
  gitlab: GitLabClient,
  mr: Pick<MergeRequest, "project_id" | "iid">,
  botUsername: string,
  marker: string,
  body: string,
  beforeWrite?: () => Promise<void>,
): Promise<void> {
  const full = body.includes(marker) ? body : `${marker}\n${body}`;
  const notes = await gitlab.listNotes(mr.project_id, mr.iid);
  const existing = notes.find((n) => n.author.username === botUsername && n.body.includes(marker));
  await beforeWrite?.();
  if (existing) await gitlab.updateNote(mr.project_id, mr.iid, existing.id, full);
  else await gitlab.createNote(mr.project_id, mr.iid, full);
}

export function parsePayload<T extends object>(raw: string): Partial<T> {
  try {
    return JSON.parse(raw) as Partial<T>;
  } catch {
    return {};
  }
}
