# Midman API image.
#
# Build context is the repository root:
#   docker build -f deploy/docker/api.Dockerfile -t midman-api .
#
# Runtime layout (/app): dist/server.js, dist/db/migrate.js, node_modules, package.json.
# Start: node dist/server.js. Run migrations: node dist/db/migrate.js (needs DATABASE_URL).

# ---- base: Node 24 with the repo's pinned pnpm -------------------------------
FROM node:24-bookworm-slim AS base
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
WORKDIR /repo

# ---- build: install the whole workspace, build the API and its deps ----------
FROM base AS build

# Copy manifests first so the dependency layer is cached until a lockfile or
# package.json changes. The frozen install needs every workspace manifest.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc .node-version ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/worker/package.json apps/worker/
COPY packages/shared/package.json packages/shared/
COPY packages/store/package.json packages/store/
COPY packages/chain/package.json packages/chain/
COPY packages/api-client/package.json packages/api-client/
RUN pnpm install --frozen-lockfile

# Sources (filtered by .dockerignore).
COPY . .

# Build the API and its workspace dependencies (shared, chain, store, api-client).
RUN pnpm --filter @midman/api... build

# Production-only tree: API package.json + node_modules, with workspace deps
# (@midman/store, chain, shared, api-client) copied in with their built dist/.
# The API's own dist/ is then placed explicitly from the build above.
RUN pnpm --filter @midman/api --prod deploy /out \
 && rm -rf /out/dist \
 && cp -R apps/api/dist /out/dist

# ---- runtime ----------------------------------------------------------------
FROM node:24-bookworm-slim AS runtime

LABEL org.opencontainers.image.source="https://github.com/ejie0404/midman"

ENV NODE_ENV=production
WORKDIR /app

# Owned by root and read-only to the app user, with writable evidence dir mounted by compose.
COPY --from=build /out /app
RUN mkdir -p /var/lib/midman/evidence && chown -R node:node /var/lib/midman/evidence

USER node

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.js"]
