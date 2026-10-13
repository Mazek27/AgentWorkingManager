# syntax=docker/dockerfile:1.7
# AWM server (REST + MCP + built web UI) in one image.
# Build:  docker build -t awm:local .
# Run:    docker run -p 4000:4000 -v awm-data:/data awm:local
# Keep the published host port equal to AWM_PORT: the server's Host allowlist includes the port.

ARG NODE_VERSION=22

# ---------- base: node + pnpm (version pinned by package.json "packageManager") ----------
FROM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /app

# ---------- deps: install everything (dev deps needed for tsc/vite) ----------
FROM base AS deps
# better-sqlite3 downloads a prebuilt binary; the toolchain is only a fallback.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json    packages/web/
COPY plugin/package.json          plugin/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

# ---------- build: shared -> server -> web ----------
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages ./packages
RUN pnpm build

# ---------- prod-deps: production node_modules only ----------
FROM deps AS prod-deps
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --prod
# sqlite-vec ships its loadable extension as a per-platform optional dependency (sqlite-vec-linux-x64 / -arm64, glibc,
# fine on bookworm-slim). The server runs without it (FTS only), so fail the build here rather than lose semantic
# search silently when the platform package was not installed.
RUN cd packages/server && node -e "import('sqlite-vec').then((m) => console.log('sqlite-vec:', m.getLoadablePath()))"

# ---------- runtime ----------
FROM base AS runtime
ENV NODE_ENV=production \
    AWM_HOST=0.0.0.0 \
    AWM_PORT=4000 \
    AWM_DB_PATH=/data/awm.db
COPY --from=prod-deps /app/node_modules                 ./node_modules
COPY --from=prod-deps /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=prod-deps /app/packages/server/node_modules ./packages/server/node_modules
COPY package.json ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/server/package.json ./packages/server/
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/server/dist ./packages/server/dist
COPY --from=build /app/packages/web/dist    ./packages/web/dist
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.AWM_PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["node", "packages/server/dist/cli.js"]
CMD ["serve"]
