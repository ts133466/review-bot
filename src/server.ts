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
    if (typeof uuid === "string" && uuid) {
      const fresh = deps.db.prepare(`INSERT OR IGNORE INTO webhook_deliveries (event_uuid) VALUES (?)`).run(uuid);
      if (fresh.changes === 0) return { status: "duplicate delivery" };
    }

    const result = routeHook(req.body as Hook, { botUsername: deps.botUsername, reviewDrafts: deps.reviewDrafts });
    if ("ignored" in result) {
      req.log.debug({ reason: result.ignored }, "webhook ignored");
      return { status: "ignored", reason: result.ignored };
    }
    const queued = result.jobs.map((job) => deps.queue.enqueue(job));
    req.log.info({ jobs: result.jobs.map((j) => j.kind), queued }, "webhook handled");
    return { status: queued.some(Boolean) ? "queued" : "already queued" };
  });

  return app;
}
