# Stage 1: Build the React Web UI Dashboard (web/dist)
FROM node:22-slim AS web-builder

WORKDIR /app

ENV CI=true
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.11.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json ./web/package.json
RUN pnpm install --frozen-lockfile --filter web...

COPY web ./web
RUN pnpm --filter web build

# Stage 2: Build TypeScript server & prune production dependencies
FROM node:22-slim AS server-builder

WORKDIR /app

# Minimal native toolchain in case better-sqlite3 needs compilation fallback
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

ENV CI=true
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.11.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json ./web/package.json
RUN pnpm install --frozen-lockfile --filter unified-ai-provider

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY drizzle ./drizzle

RUN pnpm run build:server && pnpm prune --prod

# Stage 3: Minimal non-root Node.js 22 LTS runtime (server + Web UI)
FROM node:22-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV DATABASE_PATH=/app/data/gateway.sqlite
ENV CONFIG_PATH=/app/config/gateway.yaml

RUN mkdir -p /app/data /app/config /app/web && chown -R node:node /app

COPY --from=server-builder --chown=node:node /app/package.json ./package.json
COPY --from=server-builder --chown=node:node /app/node_modules ./node_modules
COPY --from=server-builder --chown=node:node /app/dist ./dist
COPY --from=server-builder --chown=node:node /app/drizzle ./drizzle
COPY --from=web-builder --chown=node:node /app/web/dist ./web/dist

USER node

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const port = process.env.PORT || 8787; fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));"]

CMD ["node", "dist/index.js"]
