# GitLab review bot handoff

The next step is a live trial on one approved GitLab project. The implementation has been tested on Linux with simulated GitLab and provider responses. Real provider accounts, macOS with Colima and the target Ubuntu host still need verification.

## Where to review the changes

| Area | Behavior to verify | Starting points |
| --- | --- | --- |
| Delivery and recovery | Webhook receipts and polling state advance with queued work. Reviews for one MR run serially. Publication checks the latest head and target and reuses a saved result after interruption. | [Queue](src/queue.ts), [worker](src/worker.ts), [review](src/bots/review/index.ts) |
| Model selection | Simple, standard and deep profiles request low, medium and high effort by default. Set the three profile model overrides to switch models too. | [Planner](src/bots/review/plan.ts), [routing guide](docs/review-routing.md) |
| Provider fallback | Only approved destinations receive the diff. Transient failures can advance to the next provider within a shared budget. Authentication failures and refusals stop the review. | [Router](src/bots/review/router.ts), [provider adapters](src/ai/) |
| Project rules | Host policy limits projects and tasks. The target branch's `.gitlab-bot.yml` can restrict providers, filter files and supply review instructions. | [Host settings](.env.example), [repository example](.gitlab-bot.example.yml), [configuration reader](src/repoConfig.ts) |

## Run the checks

Use Node.js 24 and Docker from the repository root. The storage test uses a temporary volume and simulated services. It interrupts publication after a backup provider responds, then checks that a replacement container can finish without generating another review.

```sh
npm ci
npm run typecheck
npm run build
npm test
docker build -t review-bot:handoff .
sh scripts/smoke-storage.sh review-bot:handoff
```

## Pilot on a Mac

1. Follow the [Colima guide](docs/colima.md). For an existing API-based installation, follow its migration steps first. Run `bash scripts/colima.sh up` and enter the GitLab connection details for the pilot project.
2. The wizard accepts two optional backups, Claude Code with a token from `claude setup-token` and Cursor with an Agent SDK user key. Skip any provider that lacks approval to receive project code. Then sign in to Codex with ChatGPT. No OpenAI API key is needed. The bot tries Codex first, then Claude Code and Cursor if enabled. Keep credentials and login codes private.
3. Check `bash scripts/colima.sh status` for a successful first poll. That poll records existing MRs without reviewing the backlog. From another GitLab account, open a small non-draft MR. Verify the summary's commit SHA, coverage, provider and effort. Push another commit and confirm that the same summary updates.
4. Try a change matching a sensitive path and check for the deep profile. Use `bash scripts/colima.sh logs` to investigate failures. A new `/bot review` comment starts a separate review with a fresh budget.

## Ubuntu rollout and recovery

**Existing installations using `./data/bots.db` must preserve that mount or migrate the database.** Before starting the new image, stop the old service, back up the database and set `BOT_DATA_SOURCE=./data` in the existing `.env` to keep the bind mount. Otherwise Compose starts with a fresh named volume. Follow the [Ubuntu guide](docs/ubuntu.md) for permissions, migration and restore commands.

For a fresh pilot set `BOT_REVIEW_ONLY=true` and restrict `BOT_ALLOWED_PROJECTS` to one numeric project ID. Run one replica per SQLite database. Confirm the last poll or webhook delivery and a real review in addition to checking `/healthz`. Monitor failed jobs, disk space and provider usage. A CLI invocation can make several billable model calls.

For rollback, stop the new service and preserve its data. Restore the pre-upgrade backup to an empty destination, restore the previous image and configuration, and verify the mount and job counts before restarting. Reconcile any MR activity since the backup. Keep databases and backups private because they can contain source excerpts.
