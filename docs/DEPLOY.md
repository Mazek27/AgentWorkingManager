# Running AWM in Docker / Kubernetes

The server is stateless apart from one SQLite file, so one container with a volume is all it needs.
Claude Code (hooks + MCP) keeps talking to `http://localhost:4000` exactly as with `pnpm serve`.

## Important: port must stay 4000

`/api` and `/mcp` reject requests whose `Host` header is not `localhost|127.0.0.1|[::1]` **with the
server's own port** (`AWM_PORT`). Publishing the container on a different host port
(`-p 4555:4000`) yields `403 Forbidden host`. To use another port set `AWM_PORT` to that port and
publish the same number (`-e AWM_PORT=4555 -p 4555:4555`), then run `awm init --url` / set `AWM_URL`
for the plugin.

## Docker

```bash
docker build -t awm:local .
docker run -d --name awm -p 4000:4000 -v awm-data:/data awm:local
# or
docker compose up -d --build
```

- Data: named volume `awm-data` mounted at `/data` (`AWM_DB_PATH=/data/awm.db`, WAL mode).
- Auth: the container binds `0.0.0.0`, which would normally require an API token from every client;
  both the compose file and the k8s Deployment set `AWM_AUTH=off` because this is a local tool
  (anyone who can reach port 4000 has full access; GitHub-issue routes then answer 503 unless
  `AWM_GITHUB_REMOTE=1`). Compose therefore publishes the port on `127.0.0.1` only, and on Docker
  Desktop the k8s `LoadBalancer` Service is reachable only from the host. Remove the variable to get a
  generated token (`#token=` in the logs) before exposing the port to a network.
- Logs: `docker logs -f awm`; add `-e AWM_LOG=1` for per-request logging.
- Migrate only: `docker run --rm -v awm-data:/data awm:local migrate`.
- Backup: `docker run --rm -v awm-data:/data -v "$PWD":/out awm:local sh -c 'cp /data/awm.db* /out/'`
  (stop the container first or accept a WAL-consistent snapshot).
- Image: multi-stage, `node:22-bookworm-slim`, runs as user `node`; `better-sqlite3` uses the
  prebuilt glibc binary. Build uses a pnpm store cache mount (`DOCKER_BUILDKIT=1` / BuildKit).

## Kubernetes (Docker Desktop)

Docker Desktop → Settings → Kubernetes → *Enable Kubernetes*. Images built locally with
`docker build` are visible to that cluster, so no registry is needed.

```bash
docker build -t awm:local .
kubectl apply -f k8s/persistent   # once: namespace + PVC with the database (pnpm k8s:init)
kubectl apply -k k8s/             # Deployment + Service
kubectl -n awm rollout status deploy/awm
kubectl -n awm get svc awm      # EXTERNAL-IP localhost, PORT 4000
```

Open http://localhost:4000. Docker Desktop maps `type: LoadBalancer` services to `localhost`, so the
port stays 4000 and the Host allowlist is satisfied. On clusters without a LoadBalancer
(kind, minikube, k3d) use `kubectl -n awm port-forward svc/awm 4000:4000` instead — **not** a
NodePort, which would change the port.

Manifests: `k8s/persistent/` holds the namespace `awm` and the PVC `awm-data` (1Gi, RWO, default
StorageClass) with the SQLite database; it is applied on its own and never deleted by Skaffold.
`k8s/` (kustomize) holds the replaceable part: Deployment with `replicas: 1` + `strategy: Recreate`
(one SQLite writer), probes against `/api/health` with an explicit `Host: localhost:4000` header, and
the `LoadBalancer` Service on 4000. Deleting the database on purpose: `kubectl delete -f k8s/persistent`.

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

Every change triggers a full `docker build` (TypeScript must be compiled; layer cache keeps it to
seconds for source-only changes, longer when `pnpm-lock.yaml` changes). If the LoadBalancer already
exposes 4000, use `skaffold dev -p no-forward` to avoid a port clash. Images are tagged by content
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

## Not covered

- Authentication: the server needs an API token only when it binds beyond loopback; this manifest turns it off with `AWM_AUTH=off` (see the Auth note above). Anything reaching the Service has full access, so do not expose it beyond your machine. See README "Security notes" and `docs/CONTRACT.md` "Authentication".
- Multiple replicas: unsupported (SQLite). Scale with more AWM instances on different ports/projects.
