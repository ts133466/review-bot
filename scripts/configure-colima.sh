#!/usr/bin/env bash
# Generate a private Codex-first Colima configuration without sourcing user input.
set +x
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
fail() { printf '%s\n' "$*" >&2; exit 1; }
settings=.env.colima
claude_settings=.env.claude-code
[[ ! -L "$settings" && ! -L "$claude_settings" ]] || fail "Refusing a symbolic link for a credentials file."
safe_value() {
  [[ "$1" != *"'"* && "$1" != *\\* && "$1" != *[[:cntrl:]]* ]] ||
    fail "Use single-line values without quotes or backslashes."
}

echo "Local pilot with ChatGPT through Codex. Use a project approved for sharing MR content with each selected provider."
if [[ -f "$settings" ]]; then
  [[ "${1:-}" == configure ]] || fail "Existing settings found. Use bash scripts/colima.sh configure to switch providers."
  # Keep the wizard's GitLab connection, scope and polling state. Never evaluate shell code from a dotenv file.
  project=$(sed -n 's/^POLL_PROJECTS=\([1-9][0-9]*\)$/\1/p' "$settings")
  [[ "$project" =~ ^[1-9][0-9]*$ ]] && grep -qx "BOT_ALLOWED_PROJECTS=$project" "$settings" ||
    fail "This is a custom project list. Preserve it and edit .env.colima manually using docs/colima.md."
  for field in GITLAB_URL GITLAB_TOKEN GITLAB_WEBHOOK_SECRET; do
    grep -q "^${field}=." "$settings" || fail "Missing $field in .env.colima"
  done
  echo "Keeping the GitLab connection and project $project. Replacing model and provider settings."
else
  read -r -p 'GitLab root URL (e.g. https://gitlab.example.com) > ' gitlab
  gitlab=${gitlab%/}
  [[ "$gitlab" =~ ^https://[^/]+ && "$gitlab" != */api/v4 && "$gitlab" != *"@"* && "$gitlab" != *[[:space:]]* ]] ||
    fail "Enter the HTTPS GitLab instance URL without credentials or /api/v4."
  read -r -p 'Numeric GitLab project ID > ' project
  [[ "$project" =~ ^[1-9][0-9]*$ ]] || fail "Expected one positive numeric project ID."
  read -r -s -p 'GitLab bot token with api scope (hidden) > ' token
  printf '\n'
  [[ -n "$token" ]] || fail "GitLab token required."
  safe_value "$gitlab"
  safe_value "$token"
  secret=$(openssl rand -hex 24)
fi

echo "Backups are optional. Entering a credential permits automatic fallback for project $project."
read -r -s -p 'Claude Code token from claude setup-token (hidden, Enter to skip) > ' claude
printf '\n'
safe_value "$claude"
case "$claude" in
  sk-ant-api*|sk-ant-sid*|sessionKey=*) fail "Use a Claude Code setup token here. Keep browser credentials private." ;;
esac
read -r -s -p 'Cursor user API key for Agent SDK (hidden, Enter to skip) > ' cursor
printf '\n'
safe_value "$cursor"

fallbacks=''
if [[ -n "$claude" ]]; then
  fallbacks='{"provider":"claude-code","model":"sonnet","projects":['"$project"']}'
fi
if [[ -n "$cursor" ]]; then
  if [[ -n "$fallbacks" ]]; then fallbacks="$fallbacks,"; fi
  fallbacks=$fallbacks'{"provider":"cursor","model":"composer-2","projects":['"$project"']}'
fi

new=$(mktemp .env.colima.new.XXXXXX)
trap 'rm -f "$new" "$new.claude"' EXIT
if [[ -f "$settings" ]]; then
  # Keep custom non-provider settings and replace the previous wizard's routing keys.
  grep -Ev '^(AI_|OPENAI_API_KEY=|CURSOR_API_KEY=|ANTHROPIC_|CLAUDE_CODE_|REVIEW_(PROVIDER|API_KEY|BASE_URL|MODEL|STRUCTURED_OUTPUT|REASONING_EFFORT|ADAPTIVE|FALLBACKS|SIMPLE_MODEL|STANDARD_MODEL|DEEP_MODEL|SIMPLE_EFFORT|STANDARD_EFFORT|DEEP_EFFORT)=|BOT_REVIEW_ONLY=)' "$settings" > "$new"
  backup=$(mktemp .env.colima.previous.XXXXXX)
  cat "$settings" > "$backup"
  echo "Existing settings backed up to $backup. Keep this file private."
else
  cat > "$new" <<ENV
GITLAB_URL='$gitlab'
GITLAB_TOKEN='$token'
GITLAB_WEBHOOK_SECRET=$secret
BOT_ALLOWED_PROJECTS=$project
POLL_PROJECTS=$project
POLL_INTERVAL_SECONDS=60
POLL_BACKFILL=false
ENV
fi
cat >> "$new" <<ENV
BOT_REVIEW_ONLY=true
AI_PROVIDER=codex
AI_MODEL=default
REVIEW_ADAPTIVE=true
REVIEW_SIMPLE_EFFORT=low
REVIEW_STANDARD_EFFORT=medium
REVIEW_DEEP_EFFORT=high
REVIEW_FALLBACKS='[$fallbacks]'
ENV
if [[ -n "$cursor" ]]; then printf "CURSOR_API_KEY='%s'\n" "$cursor" >> "$new"; fi
if [[ -n "$claude" ]]; then
  printf "CLAUDE_CODE_OAUTH_TOKEN='%s'\n" "$claude" > "$new.claude"
  mv "$new.claude" "$claude_settings"
fi
mv "$new" "$settings"
echo "Saved private settings. Codex will use ChatGPT sign-in."
