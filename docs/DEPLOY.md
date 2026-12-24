# Running AWM in Docker / Kubernetes

The server is stateless apart from one SQLite file, so one container with a volume is all it needs.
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

- Data: named volume `agentworkingmanager_awm-data` mounted at `/data` (`AWM_DB_PATH=/data/awm.db`, WAL mode).
- Auth: token auth is **on** by default. The server generates a token on the first start into `/data/token`, which
  both colours share. The proxy publishes on `127.0.0.1` only, and clients on the Docker host need no token
  (`AWM_LOCAL_PEERS=gateway`). Other clients (with `AWM_BIND=0.0.0.0`) need it: read it with
  `docker compose -p agentworkingmanager exec awm-blue cat /data/token` (or `awm-green`, whichever runs).
  `AWM_AUTH=off` in `.env` opts out: anyone who can reach the port then has full access, and on this wildcard bind
  the GitHub routes answer 503 unless `AWM_GITHUB_REMOTE=1` is set there too.
- Logs: `docker compose -p agentworkingmanager logs -f`; `AWM_LOG_LEVEL=debug` in `.env` adds per-request lines.
- Migrate only: `docker run --rm -v agentworkingmanager_awm-data:/data awm:local migrate`.
- Backup (safe while the server runs; use the colour that is running, see `docker compose -p agentworkingmanager ps`):
  `docker compose -p agentworkingmanager exec awm-blue awm backup --out /data/backups/awm.db.gz --force`.

A single standalone container, without the proxy and zero-downtime updates, is an alternative to the stack (not
next to it: both want port 4000). Do not name it `awm`: `scripts/deploy.mjs` takes a container of that name for
the old single-container layout.

```bash
docker build -t awm:local .
docker run -d --name awm-standalone -p 127.0.0.1:4000:4000 -e AWM_LOCAL_PEERS=gateway -v awm-data:/data awm:local
docker logs -f awm-standalone
docker exec awm-standalone awm backup --out /data/backups/awm.db.gz --force
```

It uses its own volume, `awm-data`. Auth is on here too (the image binds `0.0.0.0`); without
`AWM_LOCAL_PEERS=gateway` even clients on the Docker host need the token
(`docker exec awm-standalone cat /data/token`; with `-d` it is not printed in the logs). On Docker Desktop and
rootless Docker every client looks like the gateway, so do not combine that variable with a non-loopback publish.

- Image: multi-stage (the root `Dockerfile`): the web UI is built with pnpm on `node:22-bookworm-slim`, the
  `awm` binary (`crates/awm-cli`) on `rust:*-bookworm`; the runtime is `debian:bookworm-slim` with the binary,
  the built UI (`AWM_STATIC_DIR=/app/web`) and `curl` for the health check, and runs as user `awm` (uid 1000).
  Entrypoint `awm` (so `docker run ... awm:local <command>` runs `awm <command>`), default command `serve`. Build uses pnpm store and cargo registry cache mounts
  (`DOCKER_BUILDKIT=1` / BuildKit).

## PostgreSQL

The server runs on SQLite unless `AWM_DATABASE_URL` is a `postgres://` (or `postgresql://`) URL. Moving an existing
board needs its data copied first ("Moving a SQLite board" below); setting the variable alone serves an empty (or partial) database.

### The compose service

`docker-compose.yml` has a `postgres` service (`postgres:17-alpine`, user and database `awm`, volume `<project>_awm-pg-data`,
no published port) that both colours share. It sits behind the `postgres` profile, so a SQLite board never starts it.
In the host `.env` (never in git):

```bash
AWM_PG_PASSWORD=<openssl rand -hex 32>
AWM_DATABASE_URL=postgres://awm:<the same password>@postgres:5432/awm
```

A hex password needs no percent-encoding in the URL. Then `node scripts/deploy.mjs`: it starts `postgres` without
recreating it, waits until it is healthy, backs up, and only then starts the new colour. A server you run yourself
(any host other than `postgres`) needs only `AWM_DATABASE_URL`.

- `AWM_PG_PASSWORD` is used only when the volume is first initialised. To change it later run `ALTER ROLE awm PASSWORD`
  (`docker compose -p agentworkingmanager exec postgres psql -U awm awm`), then update both variables.
- The deploy script never recreates `postgres`: apply a changed image or service definition by hand. A new major
  version needs a dump and a restore.
- The `pg_dump` / `pg_restore` in the server image (17) must not be older than the server.
- `--no-build` skips the disk check, and the first PostgreSQL deploy downloads the postgres image: check free space first.
- A rollback to an image without PostgreSQL support needs `AWM_DATABASE_URL=` (set, but empty): that image reads the
  old SQLite file. With the line removed altogether the script refuses, so a lost `.env` cannot switch silently.

### A single machine, server from source

No PostgreSQL is bundled with `awm serve`: run the compose service alone, published on loopback, and point the server
at it. Only for a machine without the board stack above (it uses that project's volume).

```bash
export AWM_PG_PASSWORD=<openssl rand -hex 32>   # keep it: the volume remembers the first one
docker compose run -d --name awm-postgres -p 127.0.0.1:5432:5432 postgres
AWM_DATABASE_URL=postgres://awm:$AWM_PG_PASSWORD@127.0.0.1:5432/awm pnpm serve
```

With `AWM_DATABASE_URL` set, `awm migrate`, `export`, `purge`, `user` and `backup` work on that database (`--db <file>`
still means a SQLite file); `awm import` refuses. `awm backup` needs `pg_dump` / `pg_restore` 17 on the machine.

### Moving a SQLite board

The board in Docker: follow [the switch runbook](plans/postgres-switch-runbook.md) (window, checks, rollback).

`awm migrate-db [--db <file>]` copies the SQLite database (default `AWM_DB_PATH`, `~/.awm/awm.db`) into the empty
PostgreSQL database in `AWM_DATABASE_URL`. Stop everything that writes to the SQLite file first: the copy is one
snapshot, later writes are not in it. The file is opened read-only.

- The command creates the schema with the PostgreSQL migrations, then copies every table in one transaction. After an
  error the target has no rows, so correct the cause and run it again. A target with rows in any table is refused.
- The SQLite file must have exactly the migrations of this version: run `awm migrate --db <file>` before.
- The target needs the encoding UTF8 with a UTF-8 locale (not `C`), the `unaccent` contrib extension and `CREATE` for
  the user. The compose service has all three.
- Nothing is changed or left out silently. Values PostgreSQL cannot hold (NUL characters, invalid JSON, a value of
  another type than its column, a foreign key without its row) stop the copy before the first row; the message lists
  each `table.column` with the number of rows, never the content. So try it on a copy of the file before the real move.
- Not copied: the migration ledger, the search index (the triggers of the target build it) and the embedding tables of
  the old Node server.
- Before the commit every table is read back from PostgreSQL and compared with the source: the number of rows and a
  checksum over the values of all columns, independent of the row order (`jsonb` by content, because PostgreSQL changes
  its key order and number spelling). A difference undoes the copy and names the tables with both row counts. The output
  has one line per table, `<table>: <rows> <checksum>`, and the total time. The copy ends with `ANALYZE`, so the
  first requests get good query plans.

To compare what the two databases answer, run one server on a **copy** of the SQLite file and one on a **copy** of the
PostgreSQL database (a running server writes to its database), then:

```bash
AWM_TOKEN=<token> node scripts/compare-api.mjs http://127.0.0.1:4001 http://127.0.0.1:4002
```

The script only reads: projects, every project's tasks (with archived ones) and activity, a few single tasks, search and
MCP `recall`. It prints per request equal or different, the item counts, the time on each side and the JSON paths that
differ, never a value. Search and `recall` rank differently on PostgreSQL, so for them it prints how many results both
servers returned. Exit code 0 = all other answers are equal.

### Backup and restore

`awm backup`, the scheduled backup and the deploy backup write `pg_dump -Fc` archives: `awm-<stamp>.dump` and
`awm-deploy-<stamp>.dump`, same directory, retention and off-host copy as the SQLite files (`.dump` files share their
retention groups, so move an old `.db.gz` you want to keep out of the directory). An `--out` ending in `.db` or `.gz` is
refused. `--db <path>` still backs up that SQLite file. `AWM_PG_DUMP` / `AWM_PG_RESTORE` override the tool commands.

Restore with the server stopped, from a one-off container (the password goes in `PGPASSWORD`, not in the URL):

```bash
docker compose -p agentworkingmanager run --rm -T --no-deps -e PGPASSWORD --entrypoint sh <colour> -c \
  'pg_restore --no-owner --exit-on-error --single-transaction --clean --if-exists \
     -d postgres://awm@postgres:5432/awm /data/backups/awm-<stamp>.dump'
```

Into an empty database leave out `--clean --if-exists`. `--clean` drops only what the archive holds, so tables added by
a newer release stay; to get exactly the archive, recreate the database first.

## Kubernetes (Docker Desktop)

Docker Desktop → Settings → Kubernetes → *Enable Kubernetes*. Images built locally with
`docker build` are visible to that cluster, so no registry is needed.

```bash
docker build -t awm:local .
kubectl apply -f k8s/persistent   # once: namespace + PVC with the database (pnpm k8s:init)
kubectl apply -k k8s/             # Deployment + Service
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

Manifests: `k8s/persistent/` holds the namespace `awm` and the PVC `awm-data` (1Gi, RWO, default
StorageClass) with the SQLite database; it is applied on its own and never deleted by Skaffold.
`k8s/` (kustomize) holds the replaceable part: Deployment with `replicas: 1` + `strategy: Recreate`
(one SQLite writer), probes against `/api/health` with an explicit `Host: localhost:4000` header, and
the `ClusterIP` Service on 4000. Deleting the database on purpose: `kubectl delete -f k8s/persistent`.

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

Every change triggers a full `docker build` (the web UI and the Rust binary must be compiled; the layer
cache keeps the dependency layers, so a source-only change recompiles only the workspace crates; longer when
`pnpm-lock.yaml` or `Cargo.lock` changes). If something else already
forwards 4000, use `skaffold dev -p no-forward` to avoid a port clash. Images are tagged by content
hash, so a rollout happens only when the build output actually changed.

Remove: `kubectl delete -k k8s/` (add `kubectl -n awm delete pvc awm-data` to drop the data).

## WebSockets and blue/green deploys

`GET /api/ws` (live updates) goes through the Caddy `proxy` like any request; Caddy forwards the upgrade
without extra configuration. A connection is pinned to the colour that accepted it. When
`scripts/deploy.mjs` drains the old colour, the server closes its sockets with code `1012` (service
restart); the client reconnects, the proxy routes it to the new colour and the first message (`hello`)
carries a different `instanceId` (the client then resyncs). The web UI always uses the WebSocket
(`AWM_WS=off` turns the route off and with it the live updates); see CONTRACT "WebSocket". In `pnpm dev` the Vite `/api` proxy has `ws: true`.
`scripts/ws-drain-check.mjs` checks this end to end against a test stack.

## Monitoring with Prometheus

`GET /metrics` (app root, not under `/api`) serves Prometheus text format: HTTP latency by route and status, open WebSocket clients, SQLite file and WAL size, mail and webhook outbox queues, the `awm_embeddings_*` gauges (always 0: the server has no embeddings, ADR-8), the stale sweeper and the leader lease, process memory and `awm_build_info`. The full table and the auth rule are in [CONTRACT "Metrics endpoint"](CONTRACT.md#metrics-endpoint).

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
- Multiple replicas: unsupported (SQLite). Scale with more AWM instances on different ports/projects.

## Alerts: failed backup, board down

- **Backup age.** `awm_backup_last_success_timestamp_seconds` (0 = no success seen yet by this instance). Alert when `time() - awm_backup_last_success_timestamp_seconds > 2 * 86400` (twice the daily schedule).
- **Failed backup, push.** Create one webhook on a project (UI: Webhooks, or `POST /api/projects/:id/webhooks`) with `events: ["backup.failed"]` and `format: "ntfy"` (or `slack` / `discord`). A scheduled backup records the row in every project, so one webhook is enough.
- **Board down or database broken.** `GET /api/health?ready=1` runs `SELECT 1` and answers 503 when it fails (it is also the deploy gate, the proxy probe and the Docker healthcheck). A host cron outside the board catches a dead container too:

  ```cron
  * * * * * curl -fsS -m 5 http://127.0.0.1:4000/api/health?ready=1 >/dev/null || curl -fsS -d "AWM board down" https://ntfy.sh/<your-topic>
  ```

  The plain `/api/health` stays a liveness probe (200 while draining).
