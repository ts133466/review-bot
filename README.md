# gitlab-bots

Self-hosted bots for an on-premise GitLab (Free edition works). Runs as one Docker container on a Linux VM.

**Bot 1 — AI merge request review.** When an MR is opened, gets new commits, or is marked ready, the bot reads the diff, asks Claude to review it, and posts:

- inline comments on the exact lines, with one-click GitLab suggestions for one-line fixes
- one summary comment (risk level, what the MR does, files not reviewed), updated in place on every re-review

**Bot 2 — E2E test bot.** Your GitLab CI runners keep running the tests; the bot watches the pipelines. When an MR pipeline with e2e jobs (Playwright, Selenium…) finishes, the bot posts one results comment, updated in place on every run:

- pass/fail counts per test (from the JUnit report) or per job, with links to the failed jobs
- for each failure, Claude's estimate of the cause (**this MR**, **test needs update**, **flaky**, **infrastructure** or **unclear**), the evidence behind it, and the next step. The evidence is the error, stack trace, job log, MR diff and test history.
- test history: "fails on the default branch 3/10", "passed earlier on this commit", and tests that failed and then passed on a retry of the same commit (flaky)

It can also start e2e jobs defined with `when: manual` automatically (opt-in per repository).

**Bot 3 — Post-merge bot.** When an MR is merged, the bot posts one "After merge" comment on it and keeps it up to date:

- a **release-note entry** written by Claude: one plain-language sentence, a section (feature, fix, security…), whether users would notice, and any breaking change. Anyone can correct it with `@bot changelog <text>`, before or after the merge.
- the **default-branch pipeline** result for the merge commit, with **deployments** it made (e.g. "Deployed to staging" with the link). If that pipeline fails, the bot also mentions the MR author in a separate comment.
- **cleanup:** stops the MR's review environments (opt-in, e.g. `review/{slug}`)
- which **release** the MR shipped in

When a tag is pushed, the bot can create or update the **GitLab Release** with notes built from the MRs merged since the previous tag, grouped by section with breaking changes first. This is off by default and turned on per repository. A release description a person wrote is never overwritten.

**Comment commands** on an MR (`@<bot-username> …` or `/bot …`):

| Command | Does |
|---|---|
| `review` | runs the AI review again |
| `retest` (or `e2e`) | reruns the e2e jobs: failed ones if any, otherwise all of them. Starts manual e2e jobs, or a new MR pipeline if the latest commit has none. |
| `changelog <text>` | sets the MR's release-note entry. Prefix a section to move it: `changelog fix: Empty carts no longer crash.` Sections: `feature`, `fix`, `improvement`, `performance`, `security`, `docs`, `internal`. |
| `changelog skip` | leaves the MR out of release notes |

## How it works

```
GitLab ──webhook──▶ /webhooks/gitlab ─┐
GitLab ◀──API poll── poller ──────────┼─▶ SQLite job queue ─▶ worker ─▶ Claude ─▶ GitLab comments
```

- **Webhook mode:** GitLab pushes events. The endpoint checks the secret token, drops repeated deliveries (`X-Gitlab-Event-UUID`), queues a job and answers at once, because GitLab disables webhooks that are slow or keep failing.
- **Polling mode:** the bot asks the GitLab API for MR and pipeline activity every minute. Needs no webhook and no admin. You can run both modes at once: jobs are de-duplicated per commit, so nothing is reviewed twice.
- Failed jobs retry with backoff (3 attempts). If one still fails, the bot says so on the MR.
- The bot comments, reruns CI jobs when asked, stops environments and writes release notes when a repository turns those on. It never approves, merges or pushes code.

## Setup

### 1. Get a bot identity in GitLab

Pick one:

| Option | Who can create it | Covers |
|---|---|---|
| **Dedicated user account** (e.g. `review-bot`), plus a personal access token | Whoever creates users (often IT) | Every project you add it to as **Developer**. Best choice for many projects. |
| **Group access token** | Group Owner | Every project in the group |
| **Project access token** | Project Maintainer | One project. Good for a first trial. |

Token settings: role **Developer**, scope **`api`**. Tokens expire (one year at most by default), so note the date and rotate before then. Developer can retry and start jobs on unprotected branches (MR branches usually are), stop unprotected environments, and create releases. If something is protected, the bot reports GitLab's refusal on the MR.

### 2. Deploy on the VM

```bash
git clone <this repo> gitlab-bots && cd gitlab-bots
cp .env.example .env        # fill in GITLAB_URL, GITLAB_TOKEN, GITLAB_WEBHOOK_SECRET, ANTHROPIC_API_KEY
openssl rand -hex 24        # a good GITLAB_WEBHOOK_SECRET
docker compose up -d --build
docker compose logs -f      # look for "connected to GitLab"
```

The VM must be able to reach your GitLab and `https://api.anthropic.com` (port 443). If it needs a proxy, set `HTTPS_PROXY`, `NO_PROXY` and `NODE_USE_ENV_PROXY=1` in `.env`.

**Internal certificate authority:** if GitLab uses a certificate from your company's own CA, startup fails with a certificate error. Put the CA's PEM file in `./certs/`, then uncomment the two `NODE_EXTRA_CA_CERTS` lines in `docker-compose.yml`.

### 3. Connect GitLab to the bot

**Option A — Webhook (immediate, supports comment commands instantly).** In each project: *Settings → Webhooks → Add new webhook*

- URL: `http://<vm-host>:8080/webhooks/gitlab`
- Secret token: your `GITLAB_WEBHOOK_SECRET`
- Triggers: **Merge request events**, **Comments**, **Pipeline events** and **Tag push events**
- Use *Test → Merge request events* to check it.

If GitLab says *"Requests to the local network are not allowed"*, the VM has an internal address, and GitLab blocks those by default. An admin has to add the VM's host name or IP once, under *Admin → Settings → Network → Outbound requests → Local IP addresses and domain names that hooks and integrations can access*. Until then, use option B.

**Option B — Polling (no admin needed).** Set `POLL_PROJECTS=group/project-a,group/project-b` in `.env` and restart. Reviews, e2e reports, post-merge comments and release notes start within `POLL_INTERVAL_SECONDS`. Comment commands are noticed on the next poll. MRs that are already open are not reviewed on first start unless `POLL_BACKFILL=true`.

### 4. Make the e2e jobs readable for the bot

The bot finds e2e jobs by name: by default any job whose name contains `e2e`, `playwright`, `selenium` or `end-to-end` (change it with `e2e.jobs` in `.gitlab-bot.yml`). For per-test results, have those jobs upload a **JUnit report**. Without one, the bot still reports per job and reads the job log.

Playwright:

```yaml
e2e-playwright:
  stage: test
  image: mcr.microsoft.com/playwright:v<your-playwright-version>-noble
  script:
    - npm ci
    - npx playwright test --reporter=line,junit
  variables:
    PLAYWRIGHT_JUNIT_OUTPUT_NAME: results/junit.xml
  artifacts:
    when: always            # upload the report when tests fail too
    reports:
      junit: results/junit.xml
    paths: [playwright-report/]
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH   # history on the default branch powers flaky detection
```

Selenium: point `artifacts: reports: junit:` at what your test runner writes, e.g. `target/surefire-reports/TEST-*.xml` (Maven/JUnit/TestNG), `report.xml` from `pytest --junitxml=report.xml`, or a JUnit reporter for JavaScript runners. Keep `when: always`.

Running the e2e jobs on the default branch too lets the bot tell "this MR broke it" from "it was already failing or flaky". Jobs in child pipelines (`trigger:`) are not seen yet.

### 5. Try it

Open an MR in a connected project. The review appears in about 1–3 minutes. The e2e report appears when the pipeline finishes.

## Per-repository settings

Optional `.gitlab-bot.yml` on the repo's default branch. See [`.gitlab-bot.example.yml`](.gitlab-bot.example.yml). For review: turn it on or off, choose the lowest severity that gets an inline comment, add paths to ignore, and give team conventions to the reviewer. For e2e: job name patterns, auto-starting manual e2e jobs, turning failure analysis off, and context about your test environment. For post-merge: release-note entries on or off, the audience they're written for, pipeline reports, environments to stop. For release notes: on or off, and which tags (default `v*`). The bot reads it from the MR's **target** branch, so an MR can't change its own review settings.

## Settings (`.env`)

| Variable | Default | |
|---|---|---|
| `GITLAB_URL`, `GITLAB_TOKEN`, `GITLAB_WEBHOOK_SECRET` | — | required |
| `ANTHROPIC_API_KEY` | — | required |
| `REVIEW_MODEL` | `claude-opus-5-5` | |
| `REVIEW_EFFORT` | `high` | `low`…`max`: more effort gives deeper reviews at a higher cost |
| `REVIEW_DRAFTS` | `false` | also review draft MRs |
| `REVIEW_MAX_COMMENTS` | `20` | inline comments per run; the rest go in the summary |
| `REVIEW_MAX_DIFF_CHARS` | `400000` | files beyond this are listed as "not reviewed", never cut off silently |
| `E2E_EFFORT` | `high` | effort for explaining e2e failures (uses `REVIEW_MODEL`) |
| `E2E_MAX_FAILURES` | `15` | failures analysed per pipeline; the rest are listed |
| `E2E_MAX_LOG_CHARS` | `20000` | characters kept from the end of each failed job's log (up to 5 jobs) |
| `E2E_MAX_DIFF_CHARS` | `150000` | MR diff given as context for failure analysis |
| `CHANGELOG_EFFORT` | `low` | effort for writing release-note entries |
| `POLL_PROJECTS` / `POLL_INTERVAL_SECONDS` / `POLL_BACKFILL` | off / `60` / `false` | polling mode |
| `WORKER_CONCURRENCY` | `2` | jobs running at once |

## Security and data

- **What leaves your network:** for reviews, each MR's title, description and changed diff hunks. For e2e failure analysis, also the failed tests' messages and stack traces and the end of the failed jobs' logs. All of it goes to the Anthropic API; whole repositories are never sent. Logs can contain secrets or customer data from test environments: make sure CI masks secrets, or set `e2e.explain_failures: false` for a repository. Passing pipelines send nothing. For release-note entries, each merged MR's title, description, labels and diff are sent (turn off with `post_merge.changelog: false`). Release notes themselves are built from stored entries without another call. Get this approved by your security/compliance team first, and check your Anthropic organization's data retention settings.
- MR content, test output and logs are treated as untrusted. The model has no tools, so text hidden in them can at most affect the comment wording, never take actions.
- Give the token the Developer role only. Keep `.env` out of git (it's in `.gitignore`).
- Since the review is AI-generated, the summary says so and asks people to use their judgment.

## Cost (rough)

With `claude-opus-5-5` ($4 input / $20 output per million tokens), a typical MR (a few hundred changed lines) costs about **$0.10–0.30** per review. Very large MRs cost more. An e2e failure analysis is usually in the same range, and only runs when something failed. A release-note entry runs at low effort and should cost a few cents per merged MR. Each run logs its token use (`"review posted"` and `"e2e failures analysed"` lines).

## Development

```bash
npm install
npm test          # unit tests + end-to-end flows against fake GitLab and Claude servers
npm run dev       # reads .env, restarts on file changes
```
