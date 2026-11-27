# Midman web image (Next.js 15 standalone output).
#
# Build context is the repository root:
#   docker build -f deploy/docker/web.Dockerfile \
#     --build-arg NEXT_PUBLIC_CHAIN_ID=... \
#     --build-arg NEXT_PUBLIC_HUB_ADDRESS=... \
#     -t midman-web .
#
# NEXT_PUBLIC_* values and the /api rewrite target (MIDMAN_API_INTERNAL_URL) are
# baked in at BUILD time. Changing them requires rebuilding the image.
#
# Runtime layout (/app): apps/web/server.js, apps/web/.next/static, apps/web/public.
# Start: node apps/web/server.js

# ---- base: Node 24 with the repo's pinned pnpm -------------------------------
FROM node:24-bookworm-slim AS base
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
WORKDIR /repo

# ---- build: install the whole workspace, build the web app ------------------
FROM base AS build

# Build-time public configuration (inlined into the client bundle).
ARG NEXT_PUBLIC_CHAIN_ID
ARG NEXT_PUBLIC_RPC_URL
ARG NEXT_PUBLIC_RPC_URLS
ARG NEXT_PUBLIC_RPC_URLS_JSON
ARG NEXT_PUBLIC_HUB_ADDRESS
ARG NEXT_PUBLIC_USDC_ADDRESS
ARG NEXT_PUBLIC_EXPLORER_URL
ARG NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID
ARG NEXT_PUBLIC_EVIDENCE_AUTH_DOMAIN
# Server-side rewrite target for /api/:path* (next.config.mjs), baked at build time.
ARG MIDMAN_API_INTERNAL_URL=http://api:3001

ENV NEXT_PUBLIC_CHAIN_ID=${NEXT_PUBLIC_CHAIN_ID} \
    NEXT_PUBLIC_RPC_URL=${NEXT_PUBLIC_RPC_URL} \
    NEXT_PUBLIC_RPC_URLS=${NEXT_PUBLIC_RPC_URLS} \
    NEXT_PUBLIC_RPC_URLS_JSON=${NEXT_PUBLIC_RPC_URLS_JSON} \
    NEXT_PUBLIC_HUB_ADDRESS=${NEXT_PUBLIC_HUB_ADDRESS} \
    NEXT_PUBLIC_USDC_ADDRESS=${NEXT_PUBLIC_USDC_ADDRESS} \
    NEXT_PUBLIC_EXPLORER_URL=${NEXT_PUBLIC_EXPLORER_URL} \
    NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=${NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID} \
    NEXT_PUBLIC_EVIDENCE_AUTH_DOMAIN=${NEXT_PUBLIC_EVIDENCE_AUTH_DOMAIN} \
    MIDMAN_API_INTERNAL_URL=${MIDMAN_API_INTERNAL_URL}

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

# Build the web app and its workspace dependencies (shared, chain, api-client).
RUN pnpm --filter @midman/web... build

# ---- runtime ----------------------------------------------------------------
FROM node:24-bookworm-slim AS runtime

LABEL org.opencontainers.image.source="https://github.com/ejie0404/midman"

ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app

# Standalone server (apps/web/server.js plus traced node_modules), then the
# static client assets and public files that standalone output does not copy.
COPY --from=build /repo/apps/web/.next/standalone /app
COPY --from=build /repo/apps/web/.next/static /app/apps/web/.next/static
COPY --from=build /repo/apps/web/public /app/apps/web/public

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/').then((r) => process.exit(r.status < 500 ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/web/server.js"]
