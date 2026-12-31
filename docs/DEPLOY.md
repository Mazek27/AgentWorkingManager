# Running AWM in Docker / Kubernetes

The server keeps the board in PostgreSQL 17 and its token, keys, backups and logs in one data directory (`/data`).
Claude Code (hooks + MCP) keeps talking to `http://localhost:4000` exactly as with `pnpm serve`.

## Important: port must stay 4000

The server rejects requests (`403 Forbidden host`) whose `Host` header is not an allowed name: `localhost`,
`127.0.0.1`, `[::1]` or a name in `AWM_ALLOWED_HOSTS`, bare or **with the server's own port** (`AWM_PORT`).
Publishing the container on a different host port (`-p 4555:4000`) therefore fails. To use another port set
`AWM_PORT` to that port and publish the same number (`-e AWM_PORT=4555 -p 4555:4555`; for compose,
`AWM_PORT=4555` in `.env`, then `node scripts/deploy.mjs --proxy`), then run `awm init --url` / set `AWM_URL`
for the plugin.

## Docker

The normal setup is the blue/green stack of `docker-compose.yml` (a Caddy `proxy` in front of `awm-blue` /
`awm-green`; README "Docker (zero-downtime updates)"), built and updated by one script, run from the repo root:

```bash
node scripts/deploy.mjs
```

- Data: the database on the volume `agentworkingmanager_awm-pg-data` (service `postgres`, see "PostgreSQL"), the data directory on `agentworkingmanager_awm-data`, mounted at `/data`. `AWM_PG_PASSWORD` in `.env` is required.
- Auth: token auth is **on** by default. The server generates a token on the first start into `/data/token`, which
  both colours share. The proxy publishes on `127.0.0.1` only, and clients on the Docker host need no token
  (`AWM_LOCAL_PEERS=gateway`). Other clients (with `AWM_BIND=0.0.0.0`) need it: read it with
  `docker compose -p agentworkingmanager exec awm-blue cat /data/token` (or `awm-green`, whichever runs).
  `AWM_AUTH=off` in `.env` opts out: anyone who can reach the port then has full access, and on this wildcard bind
  the GitHub routes answer 503 unless `AWM_GITHUB_REMOTE=1` is set there too.
- Logs: `docker compose -p agentworkingmanager logs -f`; `AWM_LOG_LEVEL=debug` in `.env` adds per-request lines.
- Migrate only: `docker compose -p agentworkingmanager run --rm --no-deps awm-blue migrate`.
- Backup (safe while the server runs; use the colour that is running, see `docker compose -p agentworkingmanager ps`):
  `docker compose -p agentworkingmanager exec awm-blue awm backup --out /data/backups/awm.dump --force`.

A single standalone container, without the proxy and zero-downtime updates, is an alternative to the stack (not
next to it: both want port 4000). Do not name it `awm`: `scripts/deploy.mjs` takes a container of that name for
the old single-container layout.

```bash
docker build -t awm:local .
docker run -d --name awm-standalone -p 127.0.0.1:4000:4000 -e AWM_DATABASE_URL -e AWM_LOCAL_PEERS=gateway -v awm-data:/data awm:local
docker logs -f awm-standalone
docker exec awm-standalone awm backup --out /data/backups/awm.dump --force
```

It needs a PostgreSQL server of its own (`AWM_DATABASE_URL` in your shell, reachable from the container) and uses its own volume, `awm-data`. Auth is on here too (the image binds `0.0.0.0`); without
`AWM_LOCAL_PEERS=gateway` even clients on the Docker host need the token
(`docker exec awm-standalone cat /data/token`; with `-d` it is not printed in the logs). On Docker Desktop and
rootless Docker every client looks like the gateway, so do not combine that variable with a non-loopback publish.

- Image: multi-stage (the root `Dockerfile`): the web UI is built with pnpm on `node:22-bookworm-slim`, the
  `awm` binary (`crates/awm-cli`) on `rust:*-bookworm`; the runtime is `debian:bookworm-slim` with the binary,
  the built UI (`AWM_STATIC_DIR=/app/web`) and `curl` for the health check, and runs as user `awm` (uid 1000).
  Entrypoint `awm` (so `docker run ... awm:local <command>` runs `awm <command>`), default command `serve`. Build uses pnpm store, cargo registry and cargo build cache mounts
  (`DOCKER_BUILDKIT=1` / BuildKit).

## PostgreSQL

PostgreSQL 17 is the only database. `awm serve` and every command that opens the database need
`AWM_DATABASE_URL` (`postgres://` or `postgresql://`); without it they exit with a message.

A board that still lives in an `awm.db` (SQLite) file must be moved first, with the last release that reads it:
`main` at `302c74ee` (image `awm:last-sqlite` on the board host), whose `awm migrate-db` copies it into PostgreSQL.
`scripts/deploy.mjs` refuses to deploy over such a board.

### The compose service

`docker-compose.yml` has a `postgres` service (`postgres:17-alpine`, user and database `awm`, volume `<project>_awm-pg-data`,
no published port) that both colours share. `AWM_DATABASE_URL` defaults to it, so the host `.env` (never in git) only
needs the password, in URL-safe characters:

```bash
AWM_PG_PASSWORD=<openssl rand -hex 24>
```

Then `node scripts/deploy.mjs`: it starts `postgres` without recreating it, waits until it is healthy, backs up, and
only then starts the new colour.

- `AWM_PG_PASSWORD` is used only when the volume is first initialised. To change it later run `ALTER ROLE awm PASSWORD`
  (`docker compose -p agentworkingmanager exec postgres psql -U awm awm`), then update the variable.
- The deploy script never recreates `postgres`: apply a changed image or service definition by hand. A new major
  version needs a dump and a restore.
- The `pg_dump` / `pg_restore` in the server image (17) must not be older than the server.
- `--no-build` skips the disk check, and the first deploy downloads the postgres image: check free space first.

### An external server

Set `AWM_DATABASE_URL` (percent-encode special characters of the password). The database needs the encoding `UTF8`
with a UTF-8 locale that is not `C` (search depends on it and nothing checks it), the `unaccent` contrib extension and
`CREATE` for the user. The deploy script uses such a server and does not manage it.

### A single machine, server from source

No PostgreSQL is bundled with `awm serve`. Install it ([INSTALL-NATIVE.md](INSTALL-NATIVE.md#postgresql-17)), or run the
compose service alone, published on loopback (only on a machine without the board stack above: it uses that project's
volume):

```bash
export AWM_PG_PASSWORD=<openssl rand -hex 24>   # keep it: the volume remembers the first one
docker compose run -d --name awm-postgres -p 127.0.0.1:5432:5432 postgres
AWM_DATABASE_URL=postgres://awm:$AWM_PG_PASSWORD@127.0.0.1:5432/awm pnpm serve
```

### Backup and restore

`awm backup`, the scheduled backup and the deploy backup write `pg_dump -Fc` archives: `awm-<stamp>.dump` and
`awm-deploy-<stamp>.dump`, in `/data/backups`, with retention and off-host copy as in the README "Backup & restore".

`awm import <file.dump>` restores one: it checks the file, refuses while a server runs, saves the current database as
`awm-pre-import-<timestamp>.dump` and restores in one transaction. On the compose stack it is a planned stop: stop the
running colour, then import from a one-off container and start the colour again
(`scripts/board-switch.mjs arrive --from <dir>` does all three):

```bash
docker compose -p agentworkingmanager run --rm -T --no-deps <colour> import /data/backups/awm-<stamp>.dump --yes
```

## Kubernetes (Docker Desktop)

Docker Desktop → Settings → Kubernetes → *Enable Kubernetes*. Images built locally with
`docker build` are visible to that cluster, so no registry is needed.

```bash
docker build -t awm:local .
kubectl apply -f k8s/persistent   # once: namespace + PVCs (pnpm k8s:init)
kubectl -n awm create secret generic awm-postgres --from-literal=password="$(openssl rand -hex 24)"   # once
kubectl apply -k k8s/             # server + PostgreSQL
kubectl -n awm rollout status deploy/awm
kubectl -n awm port-forward svc/awm 4000:4000   # not needed under Skaffold, which forwards 4000 itself
```

The Service is `ClusterIP`: the board is not exposed outside the cluster, and API auth is on (the
pod binds `0.0.0.0`, so the server generates a token on the first start into `/data/token` on the
PVC, `AWM_HOME=/data`; it survives restarts). Get the login link, then open it (port 4000 stays, so
the Host allowlist is satisfied; do not use a NodePort):

```bash
kubectl -n awm exec deploy/awm -- cat /data/token   # the token; browser: http://localhost:4000/#token=<token>
```

Remote clients set `AWM_TOKEN` to it (see README "Security notes"). To expose the board beyond the
cluster, add your own Ingress with TLS and `AWM_ALLOWED_HOSTS`; never publish it without the token.

Manifests: `k8s/persistent/` holds the namespace `awm` and the PVCs `awm-data` (the data directory) and `awm-pg-data`
(the database); it is applied on its own and never deleted by Skaffold. `k8s/` (kustomize) holds the replaceable part:
PostgreSQL (`postgres.yaml`; its password is the Secret `awm-postgres`, made by hand), the server Deployment with
`replicas: 1` + `strategy: Recreate`, probes against `/api/health` with an explicit `Host: localhost:4000` header, and
the `ClusterIP` Services. Deleting the data on purpose: `kubectl delete -f k8s/persistent`.

Update after a code change (manual):

```bash
docker build -t awm:local . && kubectl -n awm rollout restart deploy/awm
```

Note: `k8s/deployment.yaml` references `image: awm`; `k8s/kustomization.yaml` pins the tag to
`awm:local` via `images:`, so plain `kubectl apply -k k8s/` uses the locally built image. Skaffold
matches the image by name and replaces the tag with its own content hash.

Docker Desktop runs Kubernetes in **kind mode** (since 4.38); local images are visible to the cluster
only with the containerd image store enabled (Settings → General → *Use containerd for pulling and
storing images*). A pod stuck in `ImagePullBackOff` for `awm` means the tag does not exist locally.

### Skaffold (auto rebuild + redeploy)

[Skaffold](https://skaffold.dev) watches the sources, rebuilds the image, redeploys `k8s/`,
streams the pod logs and port-forwards 4000 → `localhost:4000`. A before-deploy hook applies
`k8s/persistent/` (namespace + PVC) so the database survives every cleanup:

```bash
pnpm k8s:dev        # = skaffold dev --port-forward=user   (Ctrl+C removes Deployment + Service, keeps the DB)
pnpm k8s:deploy     # = skaffold run    (build + deploy once, leave running)
pnpm k8s:delete     # = skaffold delete (Deployment + Service only)
```

Every change triggers a full `docker build` (the web UI and the Rust binary must be compiled; a BuildKit
cache mount keeps `target/`, so a source change recompiles only the changed crates and those that depend on them; longer when
`pnpm-lock.yaml` or `Cargo.lock` changes). If something else already
forwards 4000, use `skaffold dev -p no-forward` to avoid a port clash. Images are tagged by content
hash, so a rollout happens only when the build output actually changed.

Remove: `kubectl delete -k k8s/` (add `kubectl -n awm delete pvc awm-data awm-pg-data` to drop the data).

## WebSockets and blue/green deploys

`GET /api/ws` (live updates) goes through the Caddy `proxy` like any request; Caddy forwards the upgrade
without extra configuration. A connection is pinned to the colour that accepted it. When
`scripts/deploy.mjs` drains the old colour, the server closes its sockets with code `1012` (service
restart); the client reconnects, the proxy routes it to the new colour and the first message (`hello`)
carries a different `instanceId` (the client then resyncs). The web UI always uses the WebSocket
(`AWM_WS=off` turns the route off and with it the live updates); see CONTRACT "WebSocket". In `pnpm dev` the Vite `/api` proxy has `ws: true`.
`scripts/ws-drain-check.mjs` checks this end to end against a test stack.

## Monitoring with Prometheus

`GET /metrics` (app root, not under `/api`) serves Prometheus text format: HTTP latency by route and status, open WebSocket clients, the database connection pool, mail and webhook outbox queues, the `awm_embeddings_*` gauges (always 0: the server has no embeddings, ADR-8), the stale sweeper and the leader lease, process memory and `awm_build_info`. The full table and the auth rule are in [CONTRACT "Metrics endpoint"](CONTRACT.md#metrics-endpoint).

Scrape config, `prometheus/prometheus.yml` next to `docker-compose.yml`:

```yaml
global:
  scrape_interval: 30s

scrape_configs:
  - job_name: awm
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/awm_metrics_token
    static_configs:
      - targets: ['proxy:4000']   # the Caddy proxy on the compose network; '<host>:4000' for a board on another machine
```

Compose service (same project as the board, so it joins the default network the `proxy` service is on; from another compose file, declare `agentworkingmanager_default` as `external`):

```yaml
  prometheus:
    image: prom/prometheus:v3.5.0
    restart: unless-stopped
    command: ['--config.file=/etc/prometheus/prometheus.yml', '--storage.tsdb.path=/prometheus']
    volumes:
      - ./prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - ./prometheus/awm_metrics_token:/etc/prometheus/awm_metrics_token:ro
      - prometheus-data:/prometheus
    ports:
      - "127.0.0.1:9090:9090"

volumes:
  prometheus-data:
```

Setup:

- **Token.** A scraper in another container is not a local client (the server reads its address from the proxy's `X-Forwarded-For`), so with auth on (the default) `/metrics` needs `AWM_METRICS_TOKEN` (at least 16 printable ASCII characters, no spaces). Put the same value in `.env` as `AWM_METRICS_TOKEN` (the compose file passes it on) and in the scraper's file: `openssl rand -base64 32 | tr -d '\n' > prometheus/awm_metrics_token && chmod 644 prometheus/awm_metrics_token`. With `AWM_AUTH=off`, `/metrics` is open to whoever reaches the port (the proxy is loopback-only by default).
- **Host name.** The scraper sends `Host: proxy:4000`, which the server's Host guard rejects unless the name is allowed: add `AWM_ALLOWED_HOSTS=proxy` to `.env` (comma-separated with any LAN names) and run `node scripts/deploy.mjs`.
- **Colours.** A scrape goes through the proxy, so it reads whichever colour is active. `awm_leader` is 1 on the instance that holds the lease and runs the stale sweeper; the sweeper counters are per instance.

Open `http://localhost:9090` and check the target `awm` is `UP`.

## Not covered

- Authentication: the server needs an API token from non-local clients when it binds beyond loopback, and the compose stack, the standalone container and the k8s manifests all keep that on (`AWM_AUTH=off` is an explicit opt-out). The token travels in clear text over plain HTTP, so add TLS in front before exposing the board beyond a trusted network. See README "Security notes" and `docs/CONTRACT.md` "Authentication".
- Multiple replicas: not supported; the blue/green overlap is the only time two servers run. Scale with more AWM instances, each with its own database.

## Alerts: failed backup, board down

- **Backup age.** `awm_backup_last_success_timestamp_seconds` (0 = no success seen yet by this instance). Alert when `time() - awm_backup_last_success_timestamp_seconds > 2 * 86400` (twice the daily schedule).
- **Failed backup, push.** Create one webhook on a project (UI: Webhooks, or `POST /api/projects/:id/webhooks`) with `events: ["backup.failed"]` and `format: "ntfy"` (or `slack` / `discord`). A scheduled backup records the row in every project, so one webhook is enough.
- **Board down or database broken.** `GET /api/health?ready=1` runs `SELECT 1` and answers 503 when it fails (it is also the deploy gate, the proxy probe and the Docker healthcheck). A host cron outside the board catches a dead container too:

  ```cron
  * * * * * curl -fsS -m 5 http://127.0.0.1:4000/api/health?ready=1 >/dev/null || curl -fsS -d "AWM board down" https://ntfy.sh/<your-topic>
  ```

  The plain `/api/health` stays a liveness probe (200 while draining).
