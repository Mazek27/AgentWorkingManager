# syntax=docker/dockerfile:1.7
# AWM server (crates/awm-cli, binary `awm`) + built web UI. Image tag awm:local; the board is updated with
# `node scripts/deploy.mjs`.
# Build:  docker build -t awm:local .
# Run:    docker run -p 4000:4000 -v awm-data:/data -e AWM_DATABASE_URL=postgres://... awm:local
#         (PostgreSQL 17; /data holds the token, backups and logs)
# Keep the published host port equal to AWM_PORT: the server's Host allowlist includes the port.

ARG RUST_VERSION=1.99.1
ARG NODE_VERSION=22

# ---------- web: the UI is built with pnpm (shared types -> web) ----------
FROM node:${NODE_VERSION}-bookworm-slim AS web
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY packages/parity/package.json packages/parity/
COPY packages/web/package.json    packages/web/
COPY plugin/package.json          plugin/
# the parity package is in the lockfile but not needed: skip its dependencies
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @awm/web...
COPY tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY packages/web    ./packages/web
RUN pnpm --filter @awm/shared build && pnpm --filter @awm/web build

# ---------- rust-build: the sources and target/ live in a cache mount, so only the crates that changed are compiled ----------
FROM rust:${RUST_VERSION}-bookworm AS rust-build
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates ./crates
# compiled into `GET /api/meta` `latestPluginVersion`
COPY plugin/.claude-plugin/plugin.json plugin/.claude-plugin/
# cargo compares mtimes, and COPY keeps those of the checkout: another worktree's older file would pass as unchanged.
# So a file is copied into the cached tree (and gets a new mtime) only when its content differs.
RUN --mount=type=cache,id=awm-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=awm-cargo-build,target=/cache,sharing=locked \
    set -e; mkdir -p /cache/src; \
    (cd /cache/src && find . -type f) | while read -r f; do [ -e "$f" ] || rm "/cache/src/$f"; done; \
    find . -type f | while read -r f; do cmp -s "$f" "/cache/src/$f" || install -D -m 644 "$f" "/cache/src/$f"; done; \
    cd /cache/src; CARGO_TARGET_DIR=/cache/target cargo build --release --locked -p awm-cli; \
    strip -o /usr/local/bin/awm /cache/target/release/awm

# ---------- runtime ----------
FROM debian:bookworm-slim AS runtime
# postgresql-client-17 (pg_dump / pg_restore for `awm backup` / `awm import`) comes from the PGDG repository: bookworm
# only ships 15, which refuses to dump a 17 server. Keep the major equal to the `postgres` image in docker-compose.yml.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl postgresql-common \
    && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
    && apt-get install -y --no-install-recommends postgresql-client-17 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 1000 --home-dir /data awm \
    && mkdir -p /data && chown awm /data
ENV AWM_HOST=0.0.0.0 \
    AWM_PORT=4000 \
    AWM_HOME=/data \
    AWM_STATIC_DIR=/app/web
# glibc gives every thread its own heap and keeps what each one freed: 147 MB after a load test, 56 MB with two heaps.
ENV MALLOC_ARENA_MAX=2
COPY --from=rust-build /usr/local/bin/awm /usr/local/bin/awm
COPY --from=web /app/packages/web/dist /app/web
USER awm
VOLUME ["/data"]
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD curl -fsS "http://127.0.0.1:${AWM_PORT}/api/health?ready=1" >/dev/null || exit 1
ENTRYPOINT ["awm"]
CMD ["serve"]
