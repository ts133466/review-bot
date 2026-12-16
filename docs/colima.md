# Run GitLab reviews with your ChatGPT subscription on a Mac

This Colima launcher uses **Codex CLI with ChatGPT sign-in** for one GitLab project. No OpenAI API key is required. If you opt in, the fallback order is **Codex → Claude Code → Cursor**. Each service runs under its own account, model access, usage limits and billing terms. Verify that your plans and organization allow this use before enabling reviews. Keep personal sessions private. For a shared deployment use credentials and automation approved for that deployment.

The bot polls every 60 seconds. Leave your Mac awake, Colima running and your VPN connected if needed. The HTTP service listens on `127.0.0.1:18080`. No public port, webhook, host Node.js installation or host Codex installation is required.

## First run

Run the following from the extracted directory or repository root as your normal Mac user. For a named Colima profile, first use `export COLIMA_PROFILE=work` with your actual profile name from `colima list`. The default profile starts automatically if stopped. Use a Docker runtime. The launcher leaves the global Docker context unchanged.

```sh
bash scripts/colima.sh up
```

Use `bash scripts/colima.sh test` for just the offline bot smoke test. The launcher also runs this before first configuration. It builds the image, uses a temporary database and simulates review recovery across containers. Building images requires network access. If Docker CLI, Compose or Buildx is missing, install the missing Homebrew formula from `brew install docker docker-compose docker-buildx`.

**Already using the earlier OpenAI API launcher?** Stop the old bot with `bash scripts/colima.sh stop`. If you extracted this release into a different directory, copy the old private `.env.colima` into the new directory, keeping its permissions at 0600. Run `bash scripts/colima.sh configure` once, then `bash scripts/colima.sh up`. The wizard preserves the GitLab connection, single project and polling settings. It backs up the old file under `.env.colima.previous.*` and replaces its provider settings. Keep this backup private. Review any custom overrides before restarting. The Compose project name and job volume stay the same when using the same Colima profile.

## Credentials

Use a test project approved for sharing MR text, selected diffs and instructions with every provider you enable. Reviews can consume usage credits and post comments as the bot. Keep all secrets, login codes and full Docker configuration output private.

| Prompt | What to enter |
| --- | --- |
| GitLab root URL | The HTTPS instance address such as `https://gitlab.com`. Omit the project path and `/api/v4`. |
| Numeric project ID | The number from the GitLab project overview. |
| GitLab bot token | A project access token with **Developer** role and **api** scope from **Settings → Access tokens**, or a dedicated bot account token with project access. |
| Claude Code token, optional | A token generated with `claude setup-token` by an eligible Claude Code account. Press Enter to skip. |
| Cursor key, optional | A user API key authorized for the [Cursor Agent SDK](https://cursor.com/docs/api/sdk/typescript). Press Enter to skip. Admin keys are unsuitable for this step. |
| ChatGPT sign-in | Follow the official device link printed by Codex and enter the one-time code in your browser. Only use codes from your own terminal. |

The Claude and Cursor prompts use hidden input. Entering a credential enables automatic fallback to that provider for the selected project. Leave both empty for Codex alone.

### ChatGPT through Codex

The launcher runs `codex login --device-auth` in the dedicated Codex container. Your ChatGPT plan must include Codex and allow device authentication. If needed, enable device code sign-in in your ChatGPT security settings or contact your workspace administrator. See [Codex authentication](https://developers.openai.com/codex/auth/) and [non-interactive usage](https://developers.openai.com/codex/noninteractive/). The login is stored in a private Docker volume. Do not copy browser cookies, access tokens or your Mac's Codex configuration into the bot.

### Claude Code

If you need the token and have Claude Code installed on the Mac, run this in a separate terminal.

```sh
claude setup-token
```

If you don't have Claude Code installed on your Mac, use the launcher to run the official CLI in a disposable container.

```sh
bash scripts/colima.sh claude-token
```

Complete the provider's authorization flow locally. The wizard writes the result to `.env.claude-code` for the Claude Code container only. Use a Claude Code setup token from an eligible account, as described in [Anthropic's automation setup](https://github.com/anthropics/claude-code-action/blob/main/docs/setup.md). A browser session, generic gateway bearer token or Anthropic API key is a different credential. If you have one of these instead, skip this prompt. The existing `anthropic` API adapter supports Anthropic Console API keys separately.

### Cursor

The bot uses the official Cursor SDK with a temporary home, an empty virtual filesystem and no enabled agent tools. Cursor receives the text for inference. The default model ID is `composer-2`. Adjust it in the Cursor entry of `REVIEW_FALLBACKS` if your account has a different model catalog. Cursor reports provider-default effort. Confirm your account's usage and billing rules.

## Verify and operate

Wait for the launcher to report a successful GitLab poll. The first poll records existing MRs without reviewing the backlog. From a different GitLab account, open a non-draft MR or post a **new** `/bot review` comment on an open MR. Wait one polling interval plus generation time. Confirm the provider, effort and commit SHA in the review. Push a second commit to verify the summary updates.

| Task | Command |
| --- | --- |
| Check health, last poll and recent jobs | `bash scripts/colima.sh status` |
| Follow logs until Ctrl+C | `bash scripts/colima.sh logs` |
| Stop this Compose project and retain data | `bash scripts/colima.sh stop` |
| Refresh ChatGPT authorization | `bash scripts/colima.sh login` |
| Stop reviews and sign out of Codex | `bash scripts/colima.sh logout` |
| Change provider credentials or switch from the old API wizard | `bash scripts/colima.sh configure` |
| Start or apply edited settings | `bash scripts/colima.sh up` |

GitLab and optional Cursor settings live in `.env.colima`. The launcher uses a separate `.env.claude-code` and the `review-bot-colima` project. Reconfiguring without Claude removes it from the routing list. Previously stored files and backup copies may still contain credentials. Stop the old configuration before changing providers and revoke any unused tokens. A Codex logout does not revoke the other credentials. Avoid `docker compose down -v` and preserve the Colima profile if you need its data.

## Models, routing and troubleshooting

- `AI_MODEL=default` lets Codex select an account-available model. Its JSON event stream does not expose the final model ID, so the summary shows the requested name or `default`. Effort is low, medium or high by MR complexity. To switch models too, set `REVIEW_SIMPLE_MODEL`, `REVIEW_STANDARD_MODEL` and `REVIEW_DEEP_MODEL` to Codex IDs available to your account. See [review routing and repository rules](review-routing.md).
- Transient unavailability and rate limits trigger the next permitted backup. Login errors, refusals and invalid responses stop the review. Fix credentials and post a fresh command. The request budget counts each CLI invocation or Cursor run once. Internal model turns and retries can consume additional quota. Codex and Cursor check reported output tokens after generation.
- The CLI containers share only private Unix sockets with the bot. Neither receives the GitLab token, repository checkout or job database. The Claude Code CLI has external tools disabled. Codex uses a read-only sandbox with shell and web search disabled.
- If the initial poll is still running, wait a minute and check status again. Check your VPN, project ID, bot permissions, token expiry and whether GitLab resolves inside Colima. For a company CA see the [runtime certificate instructions](ubuntu.md#internal-certificate-authorities).
- If port 18080 is occupied, set `export REVIEW_BOT_PORT=18081` before running launcher commands in that terminal.
