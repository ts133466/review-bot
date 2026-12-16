import { createAiClients, resolveSpecsWithSources, startupWarnings, TASKS } from "./ai/index.js";
import { pruneHistory } from "./bots/e2e/history.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { GitLabClient } from "./gitlab/client.js";
import { Poller } from "./poller.js";
import { Queue } from "./queue.js";
import { buildServer } from "./server.js";
import { Worker } from "./worker.js";

async function main() {
  const config = loadConfig();
  const aiSetup = resolveSpecsWithSources(config, process.env); // fail fast on missing AI model, key or address
  const db = openDb(config.DATABASE_PATH);
  // Purge old webhook delivery ids; GitLab only retries recent ones.
  db.prepare(`DELETE FROM webhook_deliveries WHERE received_at < datetime('now', '-7 days')`).run();
  db.prepare(`DELETE FROM jobs WHERE status IN ('done', 'skipped', 'failed') AND updated_at < datetime('now', '-30 days')`).run();
  pruneHistory(db, 90);

  const gitlab = new GitLabClient(config.GITLAB_URL, config.GITLAB_TOKEN);
  // Also verifies the URL, token and certificate setup at startup.
  const me = await gitlab.currentUser().catch((e: unknown) => {
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause : undefined;
    const code = (cause as { code?: string } | undefined)?.code ?? "";
    const hint = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)
      ? " GitLab's certificate isn't trusted: set NODE_EXTRA_CA_CERTS to your internal CA's PEM file."
      : "";
    throw new Error(`Cannot reach GitLab at ${config.GITLAB_URL}: ${cause?.message ?? (e as Error).message}${code ? ` (${code})` : ""}.${hint}`);
  });

  const queue = new Queue(db, config);
  const app = buildServer({
    db,
    queue,
    webhookSecret: config.GITLAB_WEBHOOK_SECRET,
    botUsername: me.username,
    reviewDrafts: config.REVIEW_DRAFTS,
    logLevel: config.LOG_LEVEL,
  });
  const log = app.log;
  log.info({ gitlab: config.GITLAB_URL, bot: me.username }, "connected to GitLab");
  log.info({ reviewOnly: config.BOT_REVIEW_ONLY, projects: config.BOT_ALLOWED_PROJECTS ?? "all" }, "host policy");

  const ai = createAiClients(config, process.env, (message) => log.warn(message));
  const enabledTasks = config.BOT_REVIEW_ONLY ? ["review"] as const : TASKS;
  for (const task of enabledTasks) {
    const { provider, model } = aiSetup.specs[task];
    log.info({ task, provider, model, modelFrom: aiSetup.modelSource[task] }, `AI for ${task}: ${provider} ${model}`);
  }
  for (const warning of startupWarnings(aiSetup.specs, enabledTasks)) log.warn(warning);
  for (const [profile, routes] of Object.entries(ai.reviewRoutes ?? {})) {
    const destinations = routes.map(({ client, projects }) => ({ provider: client.provider, model: client.model, projects }));
    log.info({ profile, destinations }, "review routing order");
  }

  const recovered = queue.recoverStuck();
  if (recovered) log.warn({ recovered }, "re-queued jobs interrupted by a restart");

  const deps = { config, db, gitlab, ai, botUsername: me.username, log };
  const worker = new Worker(queue, deps);
  worker.start(config.WORKER_CONCURRENCY);
  const poller = new Poller(config, db, gitlab, queue, me.username, log);
  poller.start();

  await app.listen({ host: "0.0.0.0", port: config.PORT });

  const shutdown = async (signal: string) => {
    log.info({ signal }, "shutting down; finishing current jobs");
    await app.close();
    await Promise.all([poller.stop(), worker.stop()]);
    db.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
