FROM node:24-bookworm-slim
ARG PROVIDER
ENV PROVIDER=$PROVIDER
# Each image contains only its own CLI. Keep auth outside the shared socket volume.
RUN --mount=type=secret,id=npm_ca \
    set -eu; \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi; \
    case "$PROVIDER" in \
      codex) npm install -g --no-audit --no-fund @openai/codex@0.178.0 && codex --version ;; \
      claude-code) npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.348 && claude --version ;; \
      *) exit 1 ;; \
    esac; \
    npm cache clean --force; \
    install -d -m 0700 -o node -g node /run/provider /home/node/.codex
USER node
# BuildKit applies this mode to the new directory too. The runtime user needs traversal.
COPY --chmod=0755 server.mjs ${PROVIDER}.mjs /opt/agent/
HEALTHCHECK --interval=5s --timeout=3s --retries=6 CMD ["node", "-e", "require('net').connect('/run/provider/agent.sock').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"]
CMD ["node", "/opt/agent/server.mjs"]
