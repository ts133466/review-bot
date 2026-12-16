# The full builder includes the Python and compiler toolchain needed by node-gyp.
FROM node:24-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
# An optional private registry or proxy CA is available only during npm ci.
RUN --mount=type=secret,id=npm_ca \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi && \
    npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --offline --no-audit --no-fund

# ---- run ----
FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# A checkout with umask 077 can otherwise leave package.json readable only by root.
COPY --chmod=0644 package.json ./
RUN install -d -m 0700 -o node -g node /app/data
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
