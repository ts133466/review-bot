# Adaptive GitLab reviews

The review bot classifies the MR locally before paying for a model call. With no new settings, the existing review model handles all three profiles with different requested effort. Set the model overrides to select different models. No cross-provider failover is enabled until the operator supplies backups.

## Model selection

The planner uses the full diff inventory returned by GitLab before applying the character limit. It excludes generated files and patterns matching either side of a rename. It counts additions and removals, checks both old and new paths, and prioritizes sensitive files, then ordinary code, then documentation.

| First matching condition | Profile | Primary model override | Requested effort |
| --- | --- | --- | --- |
| Sensitive path, including authentication, payments, migrations or CI settings | deep | `REVIEW_DEEP_MODEL` | `REVIEW_DEEP_EFFORT` or `REVIEW_EFFORT`, high by default |
| Documentation only | simple | `REVIEW_SIMPLE_MODEL` | `REVIEW_SIMPLE_EFFORT`, default low |
| At least 500 changed lines or 15 eligible files | deep | `REVIEW_DEEP_MODEL` | As above |
| Incomplete code diff | standard | `REVIEW_STANDARD_MODEL` | `REVIEW_STANDARD_EFFORT`, default medium |
| At most 40 changed lines and two eligible files | simple | `REVIEW_SIMPLE_MODEL` | As above |
| Other code changes | standard | `REVIEW_STANDARD_MODEL` | As above |

Configure thresholds with `REVIEW_DEEP_LINES` and `REVIEW_DEEP_FILES`. Add comma-separated globs to `REVIEW_SENSITIVE_PATHS` for your business logic. Built-in sensitive keywords apply to code. An explicit sensitive glob can also escalate a documentation file. See [the planner](../src/bots/review/plan.ts) for the complete list.

For example, use a smaller model on routine changes and reserve high effort for complex reviews. Check model names and supported effort values with the configured provider.

```ini
AI_PROVIDER=openai
AI_MODEL=gpt-5
REVIEW_SIMPLE_MODEL=gpt-5-mini
REVIEW_STANDARD_MODEL=gpt-5
REVIEW_DEEP_MODEL=gpt-5
REVIEW_SENSITIVE_PATHS=src/ledger/**,infra/**
```

Set `OPENAI_API_KEY` separately. Each profile uses the same primary endpoint and credentials. An omitted model override inherits the configured review model. Set `REVIEW_ADAPTIVE=false` to use the base model and `REVIEW_EFFORT` across all changes. This also ignores backup model overrides. Failover and the review limits still apply.

## Provider failover

The [Colima wizard](colima.md) can configure `codex` through ChatGPT sign-in, then `claude-code` and `cursor` as optional backups. Enter only credentials for approved providers. The wizard manages two optional Compose overlays, `compose.codex.yml` and `compose.claude-code.yml`, to connect the bot to private CLI sockets. For manual deployments include the matching overlay when invoking Compose. Authenticate with `docker compose -f docker-compose.yml -f compose.codex.yml run --rm --no-deps codex codex login --device-auth` for Codex. For Claude Code put `CLAUDE_CODE_OAUTH_TOKEN` in a private `.env.claude-code` file. Both CLI providers reject API key and base URL overrides. Cursor uses `CURSOR_API_KEY` in the bot environment and the official Agent SDK.

Put an ordered JSON array in `REVIEW_FALLBACKS` in the host's `.env`. Use up to five approved backups. Keep the value on one line, surrounded by single quotes. An example for GitLab projects 7 and 12 follows.

```ini
REVIEW_FALLBACKS='[{"provider":"xai","model":"grok-4","api_key_env":"XAI_API_KEY","projects":[7,12]},{"provider":"ollama","base_url":"http://gpu.internal:11434/v1","model":"qwen2.5-coder:32b","max_diff_chars":50000,"max_output_tokens":4096,"projects":[7,12]}]'
```

Set the key named by `api_key_env` in a separate environment variable. The bot validates destinations at startup. Each entry requires a known `provider` and a `model`. The other fields are optional.

- `simple_model`, `standard_model` and `deep_model` override that backup's model by profile.
- `projects` restricts the backup to the listed numeric GitLab project IDs. Omitting it permits every project served by this instance, subject to repository policy.
- `api_key_env` names a key variable. When omitted, the provider uses its usual key environment variable or SDK authentication. The bot never copies the primary's generic AI or review credentials into a backup. Only configure trusted endpoints.
- `base_url` overrides the provider address. It is required for `openai-compatible`. A custom gateway can use `structured_output` with `json_schema`, `json_object` or `prompt`, and `reasoning_effort` with a JSON boolean.
- `max_diff_chars` and `max_output_tokens` can reduce the global limits for that destination. The bot recalculates the selected files before trying a smaller backup. It flags partial coverage in the summary.

Connection failures, stalled or broken streams, HTTP 408, 429 and 5xx responses trigger failover while budget remains. A refusal, authentication problem or malformed final answer stops the review. Format negotiation and one correction of invalid JSON use the same provider and request budget. Reviews disable vendor SDK retries and Anthropic's automatic refusal fallback.

The MR summary names the responding model, provider, backup status, profile, reason and effort sent on the successful call. A provider may ignore the requested effort. If the adapter omitted the setting, the summary shows provider default.

## Host policy

Use these settings for a pilot that reviews MRs only in GitLab projects 7 and 12.

```ini
BOT_REVIEW_ONLY=true
BOT_ALLOWED_PROJECTS=7,12
```

`BOT_REVIEW_ONLY` defaults to false for existing deployments. When true, automatic reviews and manual review commands can run. The bot ignores other commands, skips pipeline, merged MR and tag polling, and needs no separate E2E or changelog credentials.

Omitting `BOT_ALLOWED_PROJECTS` allows all projects. An empty or malformed list stops startup. Use numeric project IDs even if you poll by path. The poller checks the ID after resolving the path. This list limits all tasks, independently of the project restrictions on individual backups. `POLL_PROJECTS` alone does not restrict webhooks.

Host settings take precedence over repository YAML. Blocked webhooks are acknowledged and ignored. After a restart, the worker marks previously queued jobs outside the new policy as skipped. If you later allow them, request a fresh review.

## Repository policy

A review-only example for the trusted target branch's `.gitlab-bot.yml` follows. This example requires an approved Ollama destination on the host.

```yaml
review:
  enabled: true
  allowed_providers: [ollama]
  min_severity: minor
  ignore: ["private/**"]
  instructions: Check business logic and relevant tests.
e2e:
  enabled: false
post_merge:
  enabled: false
release_notes:
  enabled: false
```

The first permitted destination handles the review. If none match, no code is sent. The optional nonempty `allowed_providers` list matches preset names, so two endpoints using the same preset are indistinguishable to the repository. Apply host-side project restrictions on backups and use a separate instance for a strict trust boundary. The list controls reviews only. E2E and changelog calls use their own settings. A missing configuration file enables both of those bots unless the host is in review-only mode.

## Time and cost limits

| Host setting | Default | Scope |
| --- | ---: | --- |
| `REVIEW_ATTEMPT_TIMEOUT_MS` | 120000 | One destination including streaming and output correction |
| `REVIEW_TOTAL_TIMEOUT_MS` | 300000 | Model time across the job, excluding GitLab calls and queue waits |
| `REVIEW_MAX_REQUESTS` | 6 | All review model requests across providers, repairs and queue retries |
| `REVIEW_COOLDOWN_MS` | 30000 | Minimum cooldown for a failed client in this process. Longer Retry-After delays are honored up to 24 hours |
| `REVIEW_MAX_DIFF_CHARS` | 400000 | Annotated diff characters per request |
| `REVIEW_MAX_OUTPUT_TOKENS` | 8192 | Tokens requested per completion, including reasoning where supported |

These limits bound work. Billing depends on the provider and failed attempts may also incur charges. For agent providers a request means a CLI invocation or SDK run. A run can make multiple internal requests. Codex and Cursor check reported output tokens after generation. Leave room for MR metadata, instructions, the output schema and response when configuring the diff budget. Character counts approximate model context usage. Whole files that do not fit are listed for human review. A local model can silently truncate input if its own context is too small.

SQLite records request counts and reserves model time before sending. An interrupted process may consume the full reserved time for its last attempt. The worker saves the validated review until publication finishes or the job becomes terminal. Treat the database and backups as confidential because findings can include source snippets. A new manual review is a separate job with its own limits.
