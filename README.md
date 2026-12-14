# gitlab-bots

Self-hosted bots for an on-premise GitLab (Free edition works). Runs as one Docker container on a Linux VM.

**Bot 1 — AI merge request review.** When an MR is opened, gets new commits, or is marked ready, the bot reads the diff, asks an AI model (Claude by default, or ChatGPT, Grok, Gemini, a local model…) to review it, and posts:

- inline comments on the exact lines, with one-click GitLab suggestions for one-line fixes
- one summary comment (risk level, what the MR does, files not reviewed), updated in place on every re-review

**Bot 2 — E2E test bot.** Your GitLab CI runners keep running the tests; the bot watches the pipelines. When an MR pipeline with e2e jobs (Playwright, Selenium…) finishes, the bot posts one results comment, updated in place on every run:

- pass/fail counts per test (from the JUnit report) or per job, with links to the failed jobs
- for each failure, the AI's estimate of the cause (**this MR**, **test needs update**, **flaky**, **infrastructure** or **unclear**), the evidence behind it, and the next step. The evidence is the error, stack trace, job log, MR diff and test history.
- test history: "fails on the default branch 3/10", "passed earlier on this commit", and tests that failed and then passed on a retry of the same commit (flaky)

It can also start e2e jobs defined with `when: manual` automatically (opt-in per repository).

**Bot 3 — Post-merge bot.** When an MR is merged, the bot posts one "After merge" comment on it and keeps it up to date:

- a **release-note entry** written by the AI: one plain-language sentence, a section (feature, fix, security…), whether users would notice, and any breaking change. Anyone can correct it with `@bot changelog <text>`, before or after the merge.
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

### The big picture

```mermaid
flowchart LR
  subgraph GL["Your GitLab"]
    EV["MR, comment, pipeline<br/>and tag events"]
    API["GitLab REST API"]
    CI["CI runners"]
  end

  subgraph VM["Linux VM: gitlab-bots container"]
    WH["Webhook endpoint<br/>/webhooks/gitlab"]
    PO["Poller<br/>every 60 s"]
    Q[("SQLite<br/>jobs + history")]
    W["Workers"]
    RB["Review bot"]
    EB["E2E test bot"]
    PB["Post-merge bot"]
  end

  CL["AI provider API<br/>(Claude, OpenAI, Grok…)"]

  EV -- "webhook (GitLab pushes)" --> WH
  API -- "polling (bot asks)" --> PO
  WH --> Q
  PO --> Q
  Q --> W
  W --> RB
  W --> EB
  W --> PB
  RB -- "diff" --> CL
  EB -- "failures, logs, diff" --> CL
  PB -- "MR text, diff" --> CL
  RB -- "comments" --> API
  EB -- "comments, job retries" --> API
  PB -- "comments, releases,<br/>environment stops" --> API
  API -. "runs jobs" .-> CI
```

Every event goes through the same steps:

1. **Receive.** GitLab sends a webhook, or the poller finds the change through the API. Either way works, and both can run at once.
2. **Check.** The webhook endpoint checks the secret token and ignores a delivery it has already seen. It answers GitLab immediately, because GitLab disables webhooks that are slow or keep failing.
3. **Queue.** The event becomes a job in SQLite. Each job has a key (for example, "review MR 12 at commit `a1b2c3`"), so the same work is never queued twice, even when the webhook and the poller both see it.
4. **Work.** A worker takes the job. The bot first reads the current state from GitLab, so it never acts on an outdated event: a review is skipped if newer commits arrived in the meantime.
5. **Retry.** If GitLab or the AI provider has a temporary problem, the job is retried after 1 and then 4 minutes. If it still fails, the bot says so on the MR. Jobs interrupted by a restart start again.

Which event starts which job:

| GitLab event | Job | Bot |
|---|---|---|
| MR opened, reopened, new commits pushed, or marked ready | `review` | Review |
| Comment `@bot review` | `review` (always runs) | Review |
| MR pipeline finished | `e2e_report` | E2E |
| MR pipeline waiting on manual e2e jobs | `e2e_play` (if `run_manual_jobs` is on) | E2E |
| Comment `@bot retest` | `e2e_run` | E2E |
| MR merged | `postmerge_mr` | Post-merge |
| Default-branch pipeline finished | `e2e_report` (records test history) and `postmerge_pipeline` | E2E, Post-merge |
| Comment `@bot changelog …` | `changelog_edit` | Post-merge |
| Tag pushed | `release_notes` (if turned on) | Post-merge |

### An MR's life with the bots

```mermaid
sequenceDiagram
  autonumber
  actor Dev as Developer
  participant GL as GitLab
  participant CI as CI runners
  participant Bot as gitlab-bots
  participant AI as AI model

  Dev->>GL: Open MR
  GL->>Bot: MR opened
  Bot->>GL: Read diff and .gitlab-bot.yml
  Bot->>AI: Review these changes
  AI-->>Bot: Summary, risk, findings
  Bot->>GL: Inline comments and review summary

  GL->>CI: Run MR pipeline
  CI-->>GL: An e2e test fails
  GL->>Bot: Pipeline finished
  Bot->>GL: Read test report and job logs
  Bot->>AI: Why did this test fail?
  AI-->>Bot: Likely cause, evidence, next step
  Bot->>GL: E2E report comment

  Dev->>GL: Push a fix
  Note over GL,Bot: The review and the e2e report run again and update their comments

  Dev->>GL: Merge
  GL->>Bot: MR merged
  Bot->>AI: Write a release-note entry
  AI-->>Bot: One sentence, section, breaking change
  Bot->>GL: After-merge comment, stop review environment

  GL->>CI: Run main pipeline, deploy to staging
  GL->>Bot: Main pipeline finished
  Bot->>GL: Update after-merge comment with result and deployment

  Dev->>GL: Push tag v1.4.0
  GL->>Bot: Tag pushed
  Bot->>GL: Create release v1.4.0 with release notes
```

### Review bot

```mermaid
flowchart TD
  A["MR opened, new commits, marked ready,<br/>or @bot review"] --> B{"Still open, not a draft,<br/>and still the latest commit?"}
  B -- no --> S["Skip"]
  B -- yes --> C["Read .gitlab-bot.yml<br/>from the target branch"]
  C --> D["Get the diff and drop lock files,<br/>build output and ignored paths"]
  D --> R["Match project rules, rate the MR's complexity<br/>and choose the effort"]
  R --> E["Number every line and send it to the AI<br/>with the team's conventions and project rules<br/>(falls back to another provider on quota)"]
  E --> F["The AI returns a summary, a risk level,<br/>and findings with file and line"]
  F --> G{"For each finding"}
  G -- "on a line in the diff" --> H["Inline comment,<br/>with a suggestion for one-line fixes"]
  G -- "raised in an earlier review" --> I["Not repeated"]
  G -- "not on a diff line" --> J["Listed in the summary"]
  H --> K["Create or update the summary comment"]
  I --> K
  J --> K
```

- Settings come from the **target** branch, so an MR can't switch off its own review or slip instructions to the reviewer.
- The MR's title, description and code are marked as untrusted text for the AI, and the AI gets no tools. Text hidden in an MR can at worst change the wording of a comment.
- Files left out (too large, ignored, deleted) are listed in the summary, never dropped silently.
- **Project rules** (`review.rules` in `.gitlab-bot.yml`) say which parts of the repository matter most, e.g. payments is `critical` and generated clients are `low`. Each rule can add review instructions and its own inline-comment threshold. Critical files are reviewed first and more thoroughly, and they're the last to be left out of an oversized MR.
- **Effort follows the MR.** With `REVIEW_EFFORT=auto` (the default), the bot rates each MR from trivial to very large by its changed lines, file count, how many areas it spans, sensitive paths (migrations, auth, CI config…) and the importance of the code it touches. It then picks the effort: `low` for a typo fix, up to `xhigh` (or `max`, if allowed) for a large change to critical code. A small change to critical code still gets at least `xhigh`, and one to a sensitive path at least `high` (the effort before `auto` existed); small diffs keep that cheap. The summary shows the rating and the effort, e.g. *Scope: medium: 312 changed lines in 8 files; touches critical code: Payments · effort **xhigh** (auto)*.

### E2E test bot

```mermaid
flowchart TD
  A["Pipeline finished"] --> B{"Has e2e jobs<br/>that ran?"}
  B -- no --> S["Skip"]
  B -- yes --> C["Read the JUnit test report,<br/>or job results if there is none"]
  C --> D["Look up each failed test's history"]
  D --> E["Record this run in the history"]
  E --> F{"Pipeline on the<br/>default branch?"}
  F -- yes --> G["History only, no comment"]
  F -- no --> H{"Any failures?"}
  H -- no --> I["Report: passed,<br/>plus tests that were flaky on this commit"]
  H -- yes --> J["Send errors, end of job logs,<br/>MR diff and history to the AI"]
  J --> K["Cause for each failure:<br/>this MR, test needs update, flaky,<br/>infrastructure or unclear"]
  K --> L["Create or update the e2e report comment"]
  I --> L
```

How the history tells "this MR broke it" from "it was already flaky":

| Signal | Meaning |
|---|---|
| The test passed earlier **on the same commit** | Nothing in the code changed, so it's flaky |
| The test also fails **on the default branch** (e.g. 3 of the last 10 runs) | It was failing before this MR |
| The test failed, then passed when retried **on the same commit** | Flaky; listed as "Flaky on this commit" |
| None of the above, and the failure matches code the MR changed | Likely caused by the MR |

`@bot retest` reruns the failed e2e jobs, or all e2e jobs if none failed. It starts manual e2e jobs that haven't run, or starts a new MR pipeline if the latest commit has none. When the rerun finishes, the same report comment is updated.

### Post-merge bot

```mermaid
flowchart TD
  M["MR merged"] --> M1["The AI writes a release-note entry,<br/>unless one was set with @bot changelog"]
  M1 --> M2["Stop review environments<br/>(if configured)"]
  M2 --> N["After-merge comment on the MR"]

  P["Default-branch pipeline finished"] --> P1["Find the MR by its merge,<br/>squash or head commit"]
  P1 --> P2["Collect failed jobs and deployments"]
  P2 --> N
  P2 -- "pipeline failed" --> P3["Mention the author<br/>in a new comment"]

  C["@bot changelog text, or skip"] --> C1["Save the new entry"]
  C1 --> N

  T["Tag pushed"] --> T1{"Release notes on,<br/>and the tag matches?"}
  T1 -- no --> TS["Skip"]
  T1 -- yes --> T2["Find the previous tag and<br/>the commits in between"]
  T2 --> T3["Collect the merged MRs<br/>whose commits are in that range"]
  T3 --> T4["Group their entries by section,<br/>breaking changes first"]
  T4 --> T5{"Release already exists?"}
  T5 -- no --> T6["Create the release"]
  T5 -- "written by the bot" --> T7["Update it"]
  T5 -- "written by a person" --> T8["Leave it alone"]
  T6 --> T9["Add 'Released in' to each MR's<br/>after-merge comment"]
  T7 --> T9
```

- An MR merged before the bot was installed still appears in release notes, using its title (`fix: Handle empty cart` becomes "Handle empty cart").
- The bot only edits a release description that still starts with its hidden marker. Delete the marker to take the text over by hand.

### What appears on an MR

Each bot keeps **one** comment per MR and edits it, instead of adding a new comment every time. For example:

> ### 🤖 AI review
> **Risk:** 🟡 Medium · **Findings:** 🟠 1 major · 🟡 1 minor · reviewed `a1b2c3d4`
>
> Adds discount codes to checkout and stores them on the order.
>
> 1 new inline comment(s).

> ### 🧪 E2E tests — ❌ 1 failure
> [Pipeline #1234](#) · `a1b2c3d4` · 41/42 tests passed · 1 failed · 6m 12s
>
> **Likely causes:** 🔧 This MR ×1
>
> | | Failure | Likely cause | Job |
> |---|---|---|---|
> | F1 | checkout.spec.ts › applies discount | 🔧 This MR (high) | [e2e-playwright](#) |

> ### 🚀 After merge
> **Release note** · ✨ Features
> > Customers can apply discount codes at checkout.
>
> **Pipeline on `main`:** ✅ passed · [#1240](#)
>
> 🌐 Deployed to [staging](#)

### What the bot can and can't do

It comments, reruns CI jobs when asked, stops environments and writes release notes when a repository turns those on. It never approves, merges or pushes code.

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
cp .env.example .env        # fill in GITLAB_URL, GITLAB_TOKEN, GITLAB_WEBHOOK_SECRET and the AI provider's key
openssl rand -hex 24        # a good GITLAB_WEBHOOK_SECRET
docker compose up -d --build
docker compose logs -f      # look for "connected to GitLab" and one "AI provider" line per task
```

The VM must be able to reach your GitLab and the AI provider's API (`https://api.anthropic.com` by default, port 443). If it needs a proxy, set `HTTPS_PROXY`, `NO_PROXY` and `NODE_USE_ENV_PROXY=1` in `.env`.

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

Optional `.gitlab-bot.yml` on the repo's default branch. See [`.gitlab-bot.example.yml`](.gitlab-bot.example.yml). For review: turn it on or off, choose the lowest severity that gets an inline comment, add paths to ignore, give team conventions to the reviewer, set the effort (`auto` or a level, kept within the bot's `REVIEW_EFFORT_MIN`/`MAX`), and define **rules** for parts of the codebase: importance (`critical`, `high`, `normal`, `low`), extra instructions, and their own `min_severity`. For e2e: job name patterns, auto-starting manual e2e jobs, turning failure analysis off, and context about your test environment. For post-merge: release-note entries on or off, the audience they're written for, pipeline reports, environments to stop. For release notes: on or off, and which tags (default `v*`). The bot reads it from the MR's **target** branch, so an MR can't change its own review settings.

## Choosing the AI provider

Claude is the default. To switch, set `AI_PROVIDER`, `AI_MODEL` and that provider's key in `.env`, then restart. No code changes.

| `AI_PROVIDER` | Service | Key variable | Example `AI_MODEL` |
|---|---|---|---|
| `anthropic` (default) | Anthropic Claude | `ANTHROPIC_API_KEY` | `claude-opus-5-5` (default) |
| `openai` | OpenAI (ChatGPT models) | `OPENAI_API_KEY` | `gpt-5` |
| `xai` | xAI Grok | `XAI_API_KEY` | `grok-4` |
| `gemini` | Google Gemini | `GEMINI_API_KEY` | `gemini-2.5-pro` |
| `openrouter` | OpenRouter: many providers with one key | `OPENROUTER_API_KEY` | `openai/gpt-5` |
| `ollama` | Ollama, on your own machine | none | `qwen2.5-coder:32b` |
| `openai-compatible` | Anything with an OpenAI-style API: vLLM, LM Studio, Azure OpenAI, an internal gateway… | `AI_API_KEY` if needed | your model's name |

Model names change often; check the provider's current list. Example: Grok for everything.

```ini
AI_PROVIDER=xai
AI_MODEL=grok-4
XAI_API_KEY=xai-...
```

**A different AI per task.** `REVIEW_PROVIDER`/`REVIEW_MODEL`, `E2E_PROVIDER`/`E2E_MODEL` and `CHANGELOG_PROVIDER`/`CHANGELOG_MODEL` override `AI_PROVIDER`/`AI_MODEL` for one task. A cheaper model for release notes, for example:

```ini
AI_PROVIDER=anthropic              # reviews and e2e analysis on claude-opus-5-5
CHANGELOG_PROVIDER=openai
CHANGELOG_MODEL=gpt-5-mini
OPENAI_API_KEY=sk-...
```

**Upgrading from an earlier version:** `REVIEW_MODEL` used to set the model for e2e analysis and release-note entries too. An existing Claude setup keeps that behaviour: while `AI_MODEL` is unset and a task runs on Claude, e2e analysis and release-note entries still use `REVIEW_MODEL` (unless `E2E_MODEL` or `CHANGELOG_MODEL` is set). Once you set `AI_MODEL`, it sets the model for every task and `REVIEW_MODEL` only affects reviews. At startup the bot logs which provider and model each task uses, and which setting the model came from. Before switching providers, remove an old `REVIEW_MODEL=claude-...` line. If you don't, the bot stops at startup and says so.

**Keys and addresses per task.** `AI_API_KEY`, `AI_BASE_URL`, `AI_STRUCTURED_OUTPUT` and `AI_REASONING_EFFORT` apply to tasks that use `AI_PROVIDER`. For a task on another provider, use `REVIEW_`, `E2E_` or `CHANGELOG_` followed by `API_KEY`, `BASE_URL`, `STRUCTURED_OUTPUT` or `REASONING_EFFORT`. These also override the `AI_*` value for that one task. Otherwise a task reads its provider's usual key variable (`OPENAI_API_KEY`, ...). For example, Claude for everything except reviews, which go to a vLLM server:

```ini
AI_PROVIDER=anthropic
REVIEW_PROVIDER=openai-compatible
REVIEW_MODEL=qwen2.5-coder-32b
REVIEW_BASE_URL=http://vllm.internal:8000/v1
REVIEW_API_KEY=...                 # if the server needs one
```

Missing models, keys or addresses stop the bot at startup with a message naming the variable to set.

**Fallback when a provider runs out of quota.** List other providers in `AI_FALLBACK` as `provider:model`, in the order to try them:

```ini
AI_PROVIDER=anthropic
AI_FALLBACK=openai:gpt-5,gemini:gemini-2.5-pro
OPENAI_API_KEY=sk-...
GEMINI_API_KEY=...
```

- The bot switches to the next provider when one reports a rate limit, used-up credit or quota (HTTP 429, 402, or a 400/403 with a specific message such as "credit balance is too low"), or is down (5xx, unreachable). It does not switch for refusals, malformed replies, a wrong key or other configuration errors (e.g. billing not enabled): those would fail the same way elsewhere or need fixing, so they're reported instead.
- A rate limit is worth retrying later; used-up credit is not. If every provider is out of credit (or you have no fallback), the job fails at once and says so on the MR instead of retrying.
- A provider that reported a quota is skipped for the time it asked for (`Retry-After`), or `AI_FALLBACK_COOLDOWN_SECONDS` (default 300). Later jobs go straight to a working provider. All tasks share this, so a quota hit during a review also moves e2e analysis over. If every provider is cooling down, the one due back first is tried; if all fail, the job is retried later as usual.
- Providers in a fallback chain retry a failed request once (instead of the SDK's default two) before the bot moves on.
- `REVIEW_FALLBACK`, `E2E_FALLBACK` and `CHANGELOG_FALLBACK` override the list for one task; `none` turns fallback off for it.
- A fallback on the same provider as the task (e.g. `anthropic:claude-sonnet-5-5`) uses the same key and address. One on `AI_PROVIDER` uses the `AI_*` values. Any other uses its usual key variable and default address, so `openai-compatible` can only be a fallback when it's `AI_PROVIDER` or the task's own provider.
- The review summary and e2e report name the provider that answered and why the others were passed over. Each switch is logged as a warning, and the startup log shows each task's chain.
- Data then goes to the fallback provider too: get it approved like the main one.

**Self-hosted models.** With Ollama on the VM itself, the bot in Docker reaches it with `AI_BASE_URL=http://host.docker.internal:11434/v1`. Add `extra_hosts: ["host.docker.internal:host-gateway"]` to the service in `docker-compose.yml` on Linux. Nothing leaves your network then, but small local models write noticeably weaker reviews. Use the largest model your hardware runs well. For Ollama on another host, set `AI_BASE_URL` (or `REVIEW_BASE_URL`, ... if only one task uses Ollama).

**Raise Ollama's context window.** Ollama gives each model a small context window by default (a few thousand tokens) and silently drops whatever doesn't fit, without an error. A large MR would then be reviewed only in part while the review looks normal. The bot logs a warning at startup when a task uses `ollama`. Raise the window to fit your diffs, within what your GPU memory allows:

- for every model: start the Ollama server with `OLLAMA_CONTEXT_LENGTH=32768` (or more), e.g. `environment: OLLAMA_CONTEXT_LENGTH: "32768"` in Ollama's own Docker service, or `systemctl edit ollama` and add `Environment="OLLAMA_CONTEXT_LENGTH=32768"`;
- or for one model: create a variant with a Modelfile containing `FROM qwen2.5-coder:32b` and `PARAMETER num_ctx 32768`, run `ollama create qwen2.5-coder-32k -f Modelfile`, and set `AI_MODEL=qwen2.5-coder-32k`.

Roughly 4 characters make a token, so also lower `REVIEW_MAX_DIFF_CHARS` (default 400000) and `E2E_MAX_DIFF_CHARS` to fit the window, e.g. `REVIEW_MAX_DIFF_CHARS=80000` for a 32k window.

**How answers are kept in shape.** Every task asks for JSON matching a fixed schema, and the bot checks the answer before using it:

- Claude uses structured outputs.
- OpenAI-style APIs get a strict JSON schema.
- If a server rejects that, the bot falls back to plain JSON mode, then to describing the schema in the prompt, and logs a warning. Set `AI_STRUCTURED_OUTPUT` (or `REVIEW_STRUCTURED_OUTPUT`, ... for one task) to skip the failed attempts.
- An answer that doesn't match the schema gets one request to fix it. If that fails too, the bot reports the failure on the MR instead of paying to resend the whole diff.
- The `*_EFFORT` settings go to Claude as effort and to OpenAI as `reasoning_effort`. For other providers they are off by default, since many models reject them. Set `AI_REASONING_EFFORT=on` (or `REVIEW_REASONING_EFFORT=on`, ... for one task) to send them anyway. If a model rejects `max` or `xhigh`, the bot steps down one level at a time. If it rejects `high`, the bot stops sending effort.
- Replies from OpenAI-style APIs are streamed, so slow reasoning models don't run into HTTP timeouts on large MRs.

**Adding a provider.**

- If it speaks the OpenAI Chat Completions API, add an entry to [`src/ai/presets.ts`](src/ai/presets.ts) with a name, address, key variable and example model. Nothing else changes.
- If it has an API of its own, write a class implementing `AiProvider` ([`src/ai/types.ts`](src/ai/types.ts)) next to [`anthropic.ts`](src/ai/anthropic.ts). Add a case for it in `createProvider` ([`src/ai/index.ts`](src/ai/index.ts)). The bots only call `generate({ system, prompt, schema, effort })` and never see which provider answered.

## Settings (`.env`)

| Variable | Default | |
|---|---|---|
| `GITLAB_URL`, `GITLAB_TOKEN`, `GITLAB_WEBHOOK_SECRET` | — | required |
| `AI_PROVIDER` | `anthropic` | see [Choosing the AI provider](#choosing-the-ai-provider) |
| `AI_MODEL` | `claude-opus-5-5` for `anthropic` | required for the other providers |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` or `AI_API_KEY` | — | the chosen provider's key |
| `AI_BASE_URL` / `AI_STRUCTURED_OUTPUT` / `AI_REASONING_EFFORT` | from the preset | for `openai-compatible` servers, or to override a preset |
| `REVIEW_PROVIDER`/`REVIEW_MODEL`, `E2E_PROVIDER`/`E2E_MODEL`, `CHANGELOG_PROVIDER`/`CHANGELOG_MODEL` | `AI_PROVIDER`/`AI_MODEL` | per-task overrides. With `AI_MODEL` unset, Claude tasks fall back to `REVIEW_MODEL` (legacy) |
| `REVIEW_`/`E2E_`/`CHANGELOG_` + `API_KEY`, `BASE_URL`, `STRUCTURED_OUTPUT`, `REASONING_EFFORT` | the `AI_*` value if the task uses `AI_PROVIDER`, else the preset | key, address and options for one task's provider |
| `AI_FALLBACK` | — | providers to switch to on quota or outage, e.g. `openai:gpt-5,gemini:gemini-2.5-pro`. `REVIEW_`/`E2E_`/`CHANGELOG_FALLBACK` per task (`none` = off) |
| `AI_FALLBACK_COOLDOWN_SECONDS` | `300` | how long a provider that hit its quota is skipped, when it didn't say |
| `REVIEW_EFFORT` | `auto` | `auto`: per MR, from its size and the importance of the code it touches. Or a fixed level `low`…`max` (more effort gives deeper reviews at a higher cost) |
| `REVIEW_EFFORT_MIN` / `REVIEW_EFFORT_MAX` | `low` / `xhigh` | bounds for `auto`, and for a level set in `.gitlab-bot.yml` |
| `REVIEW_DRAFTS` | `false` | also review draft MRs |
| `REVIEW_MAX_COMMENTS` | `20` | inline comments per run; the rest go in the summary |
| `REVIEW_MAX_DIFF_CHARS` | `400000` | files beyond this are listed as "not reviewed", never cut off silently |
| `E2E_EFFORT` | `high` | effort for explaining e2e failures |
| `E2E_MAX_FAILURES` | `15` | failures analysed per pipeline; the rest are listed |
| `E2E_MAX_LOG_CHARS` | `20000` | characters kept from the end of each failed job's log (up to 5 jobs) |
| `E2E_MAX_DIFF_CHARS` | `150000` | MR diff given as context for failure analysis |
| `CHANGELOG_EFFORT` | `low` | effort for writing release-note entries |
| `POLL_PROJECTS` / `POLL_INTERVAL_SECONDS` / `POLL_BACKFILL` | off / `60` / `false` | polling mode |
| `WORKER_CONCURRENCY` | `2` | jobs running at once |

## Security and data

- **What leaves your network:** for reviews, each MR's title, description and changed diff hunks. For e2e failure analysis, also the failed tests' messages and stack traces and the end of the failed jobs' logs. All of it goes to the AI provider you configured (Anthropic by default), or stays on your network with a self-hosted model. Whole repositories are never sent. Logs can contain secrets or customer data from test environments: make sure CI masks secrets, or set `e2e.explain_failures: false` for a repository. Passing pipelines send nothing. For release-note entries, each merged MR's title, description, labels and diff are sent (turn off with `post_merge.changelog: false`). Release notes themselves are built from stored entries without another call. Get this approved by your security/compliance team first for the provider you pick, and check that provider's data retention and training-use terms. With per-task overrides, data can go to more than one provider.
- MR content, test output and logs are treated as untrusted. The model has no tools, so text hidden in them can at most affect the comment wording, never take actions.
- Give the token the Developer role only. Keep `.env` out of git (it's in `.gitignore`).
- Since the review is AI-generated, the summary says so and asks people to use their judgment.

## Cost (rough)

With `claude-opus-5-5` ($4 input / $20 output per million tokens), a typical MR (a few hundred changed lines) costs about **$0.10–0.30** per review. Very large MRs cost more. With `REVIEW_EFFORT=auto`, small MRs run at lower effort and cost less; lower `REVIEW_EFFORT_MAX` to cap the cost of large ones. An e2e failure analysis is usually in the same range, and only runs when something failed. A release-note entry runs at low effort and should cost a few cents per merged MR. Other providers' prices differ; check their pricing pages. Each run logs its provider, model and token use (`"review posted"` and `"e2e failures analysed"` lines).

## Development

```bash
npm install
npm test          # unit tests + end-to-end flows against fake GitLab, Claude and OpenAI-compatible servers
npm run dev       # reads .env, restarts on file changes
```
