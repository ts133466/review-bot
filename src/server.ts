import Fastify, { type FastifyInstance } from "fastify";
import { timingSafeEqual } from "node:crypto";
import type { DB } from "./db.js";
import { routeHook, type Hook } from "./gitlab/events.js";
import type { Queue } from "./queue.js";

export interface ServerDeps {
  db: DB;
  queue: Queue;
  webhookSecret: string;
  botUsername: string;
  reviewDrafts: boolean;
  logLevel: string;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({
    logger: { level: deps.logLevel },
    bodyLimit: 25 * 1024 * 1024, // MR payloads with many commits can be large
  });

  app.get("/healthz", async () => ({ ok: true }));

  // An enqueue failure must also roll back the receipt, or a GitLab retry
  // would be acknowledged as a duplicate even though the work was lost.
  const receive = deps.db.transaction((uuid: string | undefined, hook: Hook) => {
    if (uuid) {
      const fresh = deps.db.prepare("INSERT OR IGNORE INTO webhook_deliveries (event_uuid) VALUES (?)").run(uuid);
      if (fresh.changes === 0) return { status: "duplicate delivery" };
    }
    const result = routeHook(hook, { botUsername: deps.botUsername, reviewDrafts: deps.reviewDrafts });
    if ("ignored" in result) return { status: "ignored", reason: result.ignored };
    if (!result.jobs.some(job => deps.queue.allows(job))) return { status: "ignored", reason: "blocked by host policy" };
    const queued = result.jobs.map((job) => deps.queue.enqueue(job));
    return { status: queued.some(Boolean) ? "queued" : "already queued", jobs: result.jobs.map((j) => j.kind), queued };
  });

  /**
   * GitLab expects a fast 2xx; slow or failing endpoints get auto-disabled.
   * So: check, record, queue, return. The worker does the real work.
   */
  app.post("/webhooks/gitlab", async (req, reply) => {
    const token = req.headers["x-gitlab-token"];
    if (typeof token !== "string" || !safeEqual(token, deps.webhookSecret)) {
      return reply.code(401).send({ error: "invalid token" });
    }

    const uuid = req.headers["x-gitlab-event-uuid"];
    const result = receive(typeof uuid === "string" ? uuid : undefined, req.body as Hook);
    if (result.reason !== undefined) {
      req.log.debug({ reason: result.reason }, "webhook ignored");
      return { status: result.status, reason: result.reason };
    }
    if (result.jobs) req.log.info({ jobs: result.jobs, queued: result.queued }, "webhook handled");
    return { status: result.status };
  });

  return app;
}
