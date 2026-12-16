#!/usr/bin/env bash
# macOS ships Bash 3.2. Keep all Docker settings scoped to this process.
set +x
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
action=${1:-up}
case "$action" in
  configure) exec bash scripts/configure-colima.sh configure ;;
  up|test|status|logs|stop|login|logout|claude-token) ;;
  *) fail "Usage: bash scripts/colima.sh [up|test|configure|login|logout|claude-token|status|logs|stop]" ;;
esac
profile=${COLIMA_PROFILE:-default}
[[ "$profile" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || fail "Invalid Colima profile name."
context=colima
if [[ "$profile" != default ]]; then context="colima-$profile"; fi

command -v colima >/dev/null || fail "Install Colima first (brew install colima)."
command -v docker >/dev/null || fail "Install the Docker CLI (brew install docker)."
unset DOCKER_HOST DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH BUILDX_BUILDER BUILDKIT_HOST
if ! colima status "$profile" >/dev/null 2>&1; then
  case "$action" in
    up|test|login|claude-token) colima start "$profile" --activate=false ;;
    *) fail "Colima profile $profile is stopped." ;;
  esac
fi
export DOCKER_CONTEXT="$context"
endpoint=$(docker context inspect "$context" --format '{{(index .Endpoints "docker").Host}}') ||
  fail "No Docker context $context. Check 'colima list' and select a Docker profile."
case "$endpoint" in
  unix://*/"$profile"/docker.sock|unix://*/.colima/docker.sock) ;;
  *) fail "Expected a local Colima Docker socket for $context." ;;
esac
docker info >/dev/null || fail "Cannot reach $context. Check that this Colima profile uses Docker."
printf 'Using Docker context %s\n' "$context"

# Homebrew also installs the plugins as standalone binaries. Avoid modifying ~/.docker.
select_plugin() {
  local name="$1" binary
  if docker "$name" version >/dev/null 2>&1; then
    plugin=(docker "$name")
    return
  fi
  binary=$(command -v "docker-$name" || true)
  if [[ -z "$binary" ]] && command -v brew >/dev/null; then
    binary="$(brew --prefix)/lib/docker/cli-plugins/docker-$name"
  fi
  [[ -x "$binary" ]] || fail "Missing Docker $name. Run: brew install docker-$name"
  plugin=("$binary")
}

build_cli() {
  select_plugin buildx
  "${plugin[@]}" build --builder "$context" --load --build-arg "PROVIDER=$1" --tag "review-bot-$1:local" scripts/agents
}

if [[ "$action" == claude-token ]]; then
  build_cli claude-code
  echo "The Claude Code login flow will display a private token. Keep it in your terminal or password manager."
  exec docker run --rm -it review-bot-claude-code:local claude setup-token
fi

export BOT_IMAGE=review-bot:colima BOT_ENV_FILE=.env.colima
export BOT_BIND_ADDRESS=127.0.0.1 PORT=${REVIEW_BOT_PORT:-18080} BOT_DATA_SOURCE=bot-data
if [[ "$action" == up || "$action" == test ]]; then
  select_plugin buildx
  "${plugin[@]}" build --builder "$context" --load --tag "$BOT_IMAGE" .
  if [[ "$action" == test || ! -e "$BOT_ENV_FILE" ]]; then
    sh scripts/smoke-storage.sh "$BOT_IMAGE"
  fi
  if [[ "$action" == test ]]; then exit 0; fi
fi

if [[ -L "$BOT_ENV_FILE" ]]; then fail "Refusing a symbolic link for $BOT_ENV_FILE."; fi
if [[ ! -f "$BOT_ENV_FILE" ]]; then
  [[ "$action" == up || "$action" == login ]] || fail "Run bash scripts/colima.sh up first."
  bash scripts/configure-colima.sh
fi

select_plugin compose
compose=("${plugin[@]}" --project-name review-bot-colima --env-file "$BOT_ENV_FILE" -f docker-compose.yml)
using_codex=false
if grep -Eq '^AI_PROVIDER=codex$|^REVIEW_PROVIDER=codex$|^REVIEW_FALLBACKS=.*"codex"' "$BOT_ENV_FILE"; then
  using_codex=true
  compose+=(-f compose.codex.yml)
fi
using_claude=false
if grep -Eq '^(AI_PROVIDER|REVIEW_PROVIDER)=claude-code$|^REVIEW_FALLBACKS=.*"claude-code"' "$BOT_ENV_FILE"; then
  [[ -f .env.claude-code && ! -L .env.claude-code ]] || fail "Run bash scripts/colima.sh configure to supply your Claude Code token."
  using_claude=true
  compose+=(-f compose.claude-code.yml)
fi
if [[ "$action" == login || "$action" == logout || "$action" == up ]]; then
  if [[ "$using_codex" == true ]]; then
    build_cli codex
    codex_cli=("${compose[@]}" run --rm --no-deps codex codex)
    if [[ "$action" == logout ]]; then
      "${compose[@]}" stop gitlab-bots codex
      "${codex_cli[@]}" logout
      exit 0
    fi
    if [[ "$action" == login ]] || ! "${compose[@]}" run -T --rm --no-deps codex codex login status; then
      echo "Sign in to your own ChatGPT account using the official device flow. Keep the code private."
      "${codex_cli[@]}" login --device-auth
    fi
    if [[ "$action" == login ]]; then exit 0; fi
  elif [[ "$action" != up ]] || grep -q '^AI_PROVIDER=openai$' "$BOT_ENV_FILE"; then
    fail "These settings use an earlier provider. Run bash scripts/colima.sh configure to switch to ChatGPT without an OpenAI API key."
  fi
  if [[ "$using_claude" == true ]]; then
    build_cli claude-code
  fi
fi

case "$action" in
  stop) "${compose[@]}" stop ;;
  logs) "${compose[@]}" logs --tail=80 -f gitlab-bots ;;
  up|status)
    if [[ "$action" == up ]]; then
      "${compose[@]}" up -d --no-build --wait --wait-timeout 120
    fi
    "${compose[@]}" ps
    curl --noproxy '*' --retry 5 --retry-connrefused --max-time 5 --fail --silent --show-error "http://127.0.0.1:$PORT/healthz"
    printf '\n'
    "${compose[@]}" exec -T gitlab-bots node --input-type=module < scripts/check-poll.mjs
    ;;
esac
