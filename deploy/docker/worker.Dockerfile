# Midman worker image.
#
# Build context is the repository root:
#   docker build -f deploy/docker/worker.Dockerfile -t midman-worker .
#
# Runtime layout (/app): dist/index.js, node_modules, package.json.
# Start: node dist/index.js. The worker exposes no HTTP port.

# ---- base: Node 24 with the repo's pinned pnpm -------------------------------
FROM node:24-bookworm-slim AS base
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
WORKDIR /repo

# ---- build: install the whole workspace, build the worker and its deps ------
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

# Build the worker and its workspace dependencies (shared, chain, store).
RUN pnpm --filter @midman/worker... build

# Production-only tree: worker package.json + node_modules, with workspace deps
# (@midman/store, chain, shared) copied in with their built dist/.
# The worker's own dist/ is then placed explicitly from the build above.
RUN pnpm --filter @midman/worker --prod deploy /out \
 && rm -rf /out/dist \
 && cp -R apps/worker/dist /out/dist

# ---- runtime ----------------------------------------------------------------
FROM node:24-bookworm-slim AS runtime

LABEL org.opencontainers.image.source="https://github.com/ejie0404/midman"

ENV NODE_ENV=production
WORKDIR /app

# Owned by root and read-only to the app user.
COPY --from=build /out /app

# Writable state dir (sponsor budget file). Created here so a named volume
# mounted at this path inherits node ownership on first use.
RUN mkdir -p /var/lib/midman && chown node:node /var/lib/midman

USER node

CMD ["node", "dist/index.js"]
