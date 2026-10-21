# AgentWorkingManager (AWM)

AWM is a local task board for Claude Code agents. Agents talk to it over MCP (HTTP) to register themselves, plan work as tasks with subtasks, tick off steps and leave notes; you watch (and edit) everything live in a React web UI. Data lives in a single SQLite file, everything runs on your machine.

```
 Claude Code agent(s)                          Browser (React UI)
        |                                            ^
        |  MCP over HTTP  (POST /mcp)                |  WS   (GET /api/ws)
        v                                            |  REST (GET/POST/PATCH /api/...)
 +--------------------------------------------------------------+
 |  AWM server (Hono, Node)                                     |
 |    /mcp  -->  MCP tools --+                                  |
 |    /api  -->  REST routes-+--> services --> SQLite (WAL)     |
 |                                   |                          |
 |                                   +--> event bus --> WS      |
 +--------------------------------------------------------------+
```

## Requirements

- Node.js >= 20
- pnpm 10+ (`npm i -g pnpm`)

## Install & run

```bash
pnpm install
pnpm build
pnpm serve          # same as: node packages/server/dist/cli.js serve
```

Open http://localhost:4000 (the server serves the built UI, the REST API and the MCP endpoint on one port).

Dev mode:

```bash
pnpm dev            # server on :4000 (tsx watch) + Vite UI on :5173 (proxies /api and /mcp to :4000)
```

### Docker (zero-downtime updates)

`docker-compose.yml` runs a Caddy `proxy` (the only published port, `127.0.0.1:4000` by default) in front of two identical server containers, `awm-blue` and `awm-green`, on one data volume (`agentworkingmanager_awm-data`; the compose project name is pinned, so any folder or git worktree reuses it). Only one colour runs in steady state. `node scripts/deploy.mjs` is the only way to update:

```bash
node scripts/deploy.mjs                    # build, back up, start the idle colour, wait healthy, drain the old one
node scripts/deploy.mjs --dry-run          # print the docker commands only
node scripts/deploy.mjs --no-build --no-backup
node scripts/deploy.mjs --no-prune         # keep dangling images and old build cache
node scripts/deploy.mjs --skip-disk-check  # build even under AWM_DEPLOY_MIN_FREE_GB (only warns)
```

Flow: a free-space check, tag the image the active colour runs as `awm:previous` (with `--no-build` only when `awm:local` no longer is that image, e.g. after a `docker load` or a rollback tag), `docker compose build`, a backup inside the active container (`/data/backups/awm-deploy-<timestamp>.db.gz`, gzip-compressed) followed by `awm backup-prune` there (the same retention as the scheduled backup, with the container's `AWM_BACKUP_KEEP` / `AWM_BACKUP_MAX_AGE_DAYS`; best effort, a failure only warns, and an image from before the command is simply not pruned that once), start the idle colour and wait for its Docker health (120 s; if it never gets healthy its logs are printed, it is removed and the old colour keeps serving), make sure the proxy runs, `docker compose stop -t 40` the old colour (SIGTERM, the server drains in-flight requests; see `AWM_DRAIN_DELAY_MS` / `AWM_DRAIN_TIMEOUT_MS` in docs/CONTRACT.md), then check `/api/health` through the proxy and prune (see Disk space). Caddy health-checks both colours every second on `/api/health?ready=1` (503 while a colour drains; plain `/api/health` stays 200, so clients and hooks never see the drain) and holds requests up to 15 s while none is healthy; it starts fine with a colour stopped.

- **First run from the old single-container layout** (a container named `awm` holds port 4000): `node scripts/deploy.mjs --migrate-legacy`, once. It starts `awm-blue` on the same volume, then stops and removes `awm` and starts the proxy; that port handover has a gap of about 1-2 s. Without the flag the script refuses.
- **Caddyfile changes**: the proxy is its own image (`awm-proxy:local`, `deploy/Dockerfile.proxy`) with `deploy/Caddyfile` baked in, so it does not depend on the checkout that deployed it, and a normal deploy never recreates it. Apply a Caddyfile change with `node scripts/deploy.mjs --proxy` (rebuilds and recreates the proxy; ~1 s gap while the port changes hands, the only way since the Caddy admin API is off). The image is built automatically when it does not exist yet (first deploy, `--migrate-legacy`).
- **Host `.env` from a git worktree**: compose reads the `.env` next to `docker-compose.yml`, which a linked git worktree (e.g. an agent's `.claude/worktrees/agent-*`) does not have. When the checkout running the script has no `.env`, `deploy.mjs` passes the main checkout's `.env` to every compose call with `--env-file` (found through the worktree's `.git` file), so a worktree deploy keeps `AWM_AUTH`, `AWM_RATE_LIMIT`, `AWM_ALLOWED_HOSTS` and the rest; the first `[deploy] env file:` line names the file used, or says that compose defaults apply when there is none.
- **Which colour is active**: the proxy adds an `X-AWM-Upstream` response header (`curl -si http://127.0.0.1:4000/api/health | grep -i x-awm-upstream`), or `docker compose ps`.
- **Model prices**: `docker-compose.yml` passes `AWM_MODEL_PRICES` through to the containers (empty = the built-in table). Export it, or put it in the `.env`, before `node scripts/deploy.mjs`, the same way as `AWM_SMTP_URL`; the next deploy applies it.
- **Disk space**: a full root filesystem truncates files mid-write and fails the build half way, so before every build (`--no-build` skips it) the script reads the free space of the repo and Docker data-root filesystems. Under `AWM_DEPLOY_WARN_FREE_GB` (default 10) it warns and first prunes this project's dangling images and build cache older than 24 h; if the space is still under `AWM_DEPLOY_MIN_FREE_GB` (default 3) it refuses to build (`--skip-disk-check` turns that into a warning; `--dry-run` prints "would refuse"). After a successful deploy it runs `docker image prune -f --filter label=com.docker.compose.project=<project>` (dangling images of this compose project only) and `docker builder prune -f --filter until=168h`; `--no-prune` skips both. Tagged images are never pruned: `awm:local` (the active colour) and `awm:previous`, the image the previous colour ran, tagged before each build because with Docker's containerd image store an image that loses its last tag disappears at once, even while a container still runs from it (real board only; a `-p` test stack never moves that tag). Manual cleanup when the disk is still full: `docker system df` (what takes the space), `docker builder prune -f` (all build cache; the next build is slower), `docker image prune -f` (all dangling images on the host), `docker image ls` for old tags to `docker image rm` by hand, and stale agent git worktrees and merged branches (`node scripts/cleanup-worktrees.mjs`, see "Cleaning up worktrees and merged branches" below). Never `docker system prune --volumes` or remove the `agentworkingmanager_awm-data` volume. Backups on the volume (`/data/backups`) are gzip-compressed (`.db.gz`, ~1.7x smaller than `awm.db` with embeddings on, see "Backup & restore") and pruned by retention (see "Backup & restore"); raw `awm-*.db` files from before compression are pruned together with the new ones, so they age out on their own (the deploy runs that retention itself right after its backup, `awm backup-prune`, instead of waiting for the 03:00 run; by hand: `docker compose exec -T awm-blue node <cli> backup-prune`).
- **Rollback**: check out the older revision and run `node scripts/deploy.mjs`, or, without a build, `docker tag awm:previous awm:local && node scripts/deploy.mjs --no-build` (the image the colour before the last deploy ran). Migrations are expand/contract so the previous version can run on the migrated database (docs/CONTRACT.md); a restore from `/data/backups` (`import`, see Backup & restore) is the last resort.
- **Deploy an image built on another machine** (no registry, no TCP Docker socket): the Docker CLI can drive the host's daemon over SSH, so the host only needs an SSH server (`sudo apt install openssh-server && sudo systemctl enable --now ssh`; key auth from the other machine with `ssh-copy-id <user>@<host>`) and the login user in the `docker` group. On the other machine, once: `docker context create awm-host --docker "host=ssh://<user>@<host-or-ip>"` (`docker --context awm-host info` tests it; Windows uses its built-in OpenSSH client). Then either load a local build, `docker save awm:local | docker --context awm-host load`, or build on the host directly, `docker --context awm-host build -t awm:local .` (the build context is uploaded over SSH). Finish with `ssh <user>@<host> 'cd ~/AgentWorkingManager && node scripts/deploy.mjs --no-build'`: the usual blue/green switch and backup without a build on the host; because the load moved the `awm:local` tag, the script first tags the image the active colour still runs as `awm:previous` (rollback), as a build would.
- **Test stack** (does not touch the real board): `AWM_PORT=4100 AWM_VOLUME=awm-zdtest-data node scripts/deploy.mjs --project awm-zdtest`, remove with `AWM_PORT=4100 AWM_VOLUME=awm-zdtest-data AWM_LLM_VOLUME=awm-zdtest-llm docker compose -p awm-zdtest down -v` (always with the volume variables: without them `down -v` resolves the real board's volume names). The host port must equal `AWM_PORT` (Host allowlist); Caddy passes the `Host` header through unchanged.
- **Open the board on the LAN**: the Docker setup asks for an API token (see "Security notes"). The server generates it on the first start into `/data/token` on the data volume, which both colours share. Read it with `docker compose -p agentworkingmanager exec awm-blue cat /data/token`, or take the `#token=` login link from `docker compose -p agentworkingmanager logs`. Clients on this machine that reach the board at `localhost` need no token. LAN clients need it: open the login link or paste the token into the form, and set `AWM_TOKEN` for the plugin, hooks and MCP clients on other machines. A client on this machine that uses the host's LAN IP arrives with that IP and needs the token too (or add the IP to `AWM_LOCAL_PEERS`). Only on a network you fully trust, `AWM_AUTH=off` turns the token off. Put the settings in a `.env` next to `docker-compose.yml` (gitignored; compose reads it on every deploy):

  ```bash
  AWM_BIND=0.0.0.0                                   # publish the proxy port on all interfaces (default 127.0.0.1)
  AWM_ALLOWED_HOSTS=mybox.local,192.168.1.20         # names and the LAN IP the board is reached by
  # AWM_AUTH=off                                     # no token at all: only on a network you fully trust
  ```

  `AWM_ALLOWED_HOSTS` is needed because the server's Host check (DNS-rebinding guard) accepts only loopback and the container's own interface IPs; a name or IP missing there answers 400/403. Then `node scripts/deploy.mjs --proxy` once (the port publication belongs to the proxy, which a plain deploy never recreates; ~1 s gap) and open `http://mybox.local:4000` or `http://192.168.1.20:4000` from any device on the network (with the token: the login link or the token form) (`.local` names resolve via mDNS on Linux, macOS, iOS and Windows 10/11). Back to loopback: remove the two lines and run `node scripts/deploy.mjs --proxy` again.
- **Rate limit**: the compose file trusts the Caddy proxy's `X-Forwarded-For` (`AWM_TRUST_PROXY=subnet`, see "Reverse proxy" in docs/CONTRACT.md), so each real client gets its own bucket of 600 requests per minute on `/api` and another on `/mcp` (`AWM_RATE_LIMIT`, default 600). Without that trust every request would come from the proxy's container IP and share one bucket. Set `AWM_RATE_LIMIT=0` in `.env` to turn the limit off.
- **Snap Docker / output to a file**: the `docker` snap (AppArmor) makes the docker CLI exit 1 without any output when its stdout is a regular file. `deploy.mjs` detects a redirected stdout/stderr (`node scripts/deploy.mjs > deploy.log 2>&1`) and pipes the docker children, forwarding their output itself, so this works. If docker still fails silently, your shell may lack the `docker` group (e.g. right after `usermod -aG docker`): run `sg docker -c "node scripts/deploy.mjs"`.
- Do not use `docker compose up -d --build` or stop the active colour by hand.

### Cleaning up worktrees and merged branches

`node scripts/cleanup-worktrees.mjs` removes the agent git worktrees that are finished and merged, and the local and remote branches that are merged into `origin/main`. It is dry-run by default and prints the plan only. Run it from the main checkout: worktree-isolated agents may not run git against other worktrees.

- `--apply`: `git worktree remove` the stale worktrees (a stale Claude Code lock is removed first), `git worktree prune`, and `git branch -D` the merged local branches.
- `--apply --remote`: also `git push origin --delete` the merged remote branches (batches of 50). Without `--remote` the remote branches are only listed.
- `--base <ref>` (default `origin/main`), `--remote-name <name>` (default `origin`), `--min-age-hours <n>` (default 24; a younger worktree is kept), `--no-fetch` (skip `git fetch --prune`), `--json` (machine-readable plan and result on stdout).
- Exit codes: 0 ok, 1 a git command failed, 2 bad arguments.

A worktree is kept when it is:

- the main worktree or the one the script runs in;
- locked by a live process (Claude Code agent locks carry the pid, `claude agent <id> (pid N ...)`);
- locked without a pid;
- not merged into the base (HEAD is not an ancestor of it);
- dirty (uncommitted or untracked changes);
- younger than `--min-age-hours`.

A local branch is kept when it is:

- `main`, `master`, `HEAD` or the base branch;
- not merged into the base;
- checked out in a kept worktree, or the `worktree-agent-<id>` branch of a kept `agent-<id>` worktree;
- the head of an open PR (`gh pr list`).

A remote branch is kept when it is one of the protected names, not merged into the base, or the head of an open PR. When `gh pr list` fails, no remote branch is deleted at all.

Squash merges are not detected, because the repo uses merge commits: a branch merged by squash stays until you delete it by hand. The script never touches a worktree of another session that is still locked by a live process.

### Local LLM (GPU)

An optional Ollama service, `llm`, runs on the host's nvidia GPU and serves embeddings for RAG (AWM-254). The board reaches it as `http://llm:11434` on the compose network. It sits in compose profile `gpu`, so a plain deploy and a machine without a GPU never start it.

Requirements: an nvidia driver and nvidia-container-toolkit (the service uses `runtime: nvidia`, which also works where the toolkit runs in CDI mode and the `--gpus` / compose device reservation path fails). After installing the toolkit, run `sudo nvidia-ctk runtime configure --runtime=docker` and restart docker. `deploy.mjs --llm` checks that the `nvidia` runtime is available and stops with a message if it is not.

```bash
node scripts/deploy.mjs --llm              # builds awm-llm:local (deploy/Dockerfile.llm), starts only `llm`
node scripts/deploy.mjs --llm --dry-run    # print the docker commands only
node scripts/deploy.mjs --llm --no-build   # reuse the image
```

It waits until the server is healthy and until the model is pulled. The first run downloads the model (about 1.2 GB for bge-m3). The board is not touched: no blue/green switch, no backup, no proxy. `-p <project>` works as usual.

**CPU only.** On a host without an nvidia GPU, or without nvidia-container-toolkit (installing it needs sudo), run the same service on the CPU:

```bash
node scripts/deploy.mjs --llm --cpu        # adds deploy/docker-compose.llm-cpu.yml (drops `runtime: nvidia`), skips the nvidia check
```

On the CPU one request of 16 long documents can take 20-30 s, close to the default `AWM_EMBED_TIMEOUT_MS` of 30 s: a batch that keeps timing out stalls the backfill (the log alternates `timed out after 30000 ms` and `is back; resuming`). So on a CPU host also set, in the `.env` next to `docker-compose.yml` (passed to the board container), then redeploy the board (`node scripts/deploy.mjs`):

```bash
AWM_EMBED_TIMEOUT_MS=120000
AWM_EMBED_BATCH=4
```

The backfill of an existing board (about 1000 documents) then takes some 15-20 minutes on 16 cores; new documents are embedded as they come.

Measured on the board host (Ryzen 7 2700X, 8 cores / 16 threads, Ollama 0.35.0 on the CPU, AWM-527): one request of 4 real board texts (median about 300 characters, p90 about 2000), and a full re-embed of the 10758 embedded documents of the live board. Quality is a quick offline check: 100 sampled documents, each title as the query against all 100 bodies (cosine), top-1 hit rate and MRR for the Polish and the English ones.

| Model | Dims | p50 / p95 per request | Docs/s | Full re-embed | Top-1 | MRR PL / EN |
| --- | --- | --- | --- | --- | --- | --- |
| `bge-m3` (fp16, default) | 1024 | 3.3 s / 9.7 s | 1.1 | ~2.7 h | 0.71 | 0.86 / 0.63 |
| `hf.co/gpustack/bge-m3-GGUF:Q8_0` | 1024 | 2.5 s / 8.5 s | 1.35 | ~2.2 h | 0.71 | 0.86 / 0.63 |
| `snowflake-arctic-embed2` | 1024 | 2.9 s / 8.7 s | 1.25 | ~2.4 h | 0.71 | 0.89 / 0.61 |
| `qwen3-embedding:0.6b` | 1024 | 5.0 s / 14.8 s | 0.7 | ~4.2 h | 0.66 | 0.81 / 0.57 |
| `paraphrase-multilingual` | 768 | 0.4 s / 0.6 s | 10 | ~18 min | 0.56 | 0.67 / 0.58 |

The host was moderately loaded (load average 9-16); under heavy load (26-42, parallel builds) bge-m3 dropped to about 0.5 docs/s with a p95 of 28 s per request of 4, which is why the timeout above is 120 s. The request size barely changes throughput (batch 1-16 all gave about 0.5 docs/s under that load), and `num_thread` 16 is slower than Ollama's default of 8 (one per physical core), so `OLLAMA_NUM_THREAD` stays unset. `paraphrase-multilingual` is fast because it reads only the first 128 tokens of a document. The Ollama library has no quantized `bge-m3` tag; the Q8_0 build above comes from Hugging Face and gives the same ranking. Any change of `AWM_EMBED_MODEL` re-embeds every document (the content hash includes the model), so a switch costs the full re-embed time above. The board host switched to `hf.co/gpustack/bge-m3-GGUF:Q8_0` (AWM-535, `AWM_EMBED_MODEL` in its host `.env`): about 20% faster than fp16 `bge-m3` at the same ranking, for a one-off full re-embed. `deploy.mjs --llm` reads `AWM_EMBED_MODEL` from its own environment, not from `.env` (compose does), so export it for that run (`AWM_EMBED_MODEL=hf.co/gpustack/bge-m3-GGUF:Q8_0 node scripts/deploy.mjs --llm --cpu`), or the script waits for the default model instead. Every later `--llm` run on that host needs `--cpu` too: a plain `--llm` stops at the nvidia runtime check. The board host 192.168.1.22 (GTX 1650, no container toolkit) runs the `llm` service this way since AWM-499; once the toolkit is installed there, a plain `node scripts/deploy.mjs --llm` moves it to the GPU (same volume, no re-download).

| Variable | Default | Meaning |
| --- | --- | --- |
| `AWM_EMBED_MODEL` | `bge-m3` | Model pulled at start (multilingual), also the model the board embeds with (see "Semantic search"). `nomic-embed-text` is a lighter alternative; `none` skips the pull. |
| `AWM_LLM_PORT` | unset | Unset: no host port. Set: publishes `127.0.0.1:<port>` through `deploy/docker-compose.llm-port.yml`. |
| `AWM_LLM_VOLUME` | `agentworkingmanager_llm-models` | Named volume with the downloaded models. |
| `AWM_LLM_KEEP_ALIVE` | `30m` | How long the model stays loaded between requests. |
| `AWM_LLM_PULL_TIMEOUT_S` | `1800` | How long `--llm` waits for the model pull. |

Quick check:

```bash
docker compose --profile gpu exec llm nvidia-smi    # the GPU is visible in the container
docker compose --profile gpu exec llm ollama ps     # the loaded model
docker compose --profile gpu logs llm               # `[llm-init]` lines show the pull
```

Updating Ollama: bump `OLLAMA_VERSION` in `deploy/Dockerfile.llm`, then run `node scripts/deploy.mjs --llm`. Only the `llm` service restarts, briefly, and the board keeps serving.

### Semantic search and `recall`

With the `llm` service above the board adds meaning-based search over everything it indexes (tasks, handoffs, subtasks, notes, messages, project notes, decisions, documents): the leader process embeds each search document with Ollama (`bge-m3`) into a `sqlite-vec` table in the same database, in the background (existing data is backfilled, board chatter such as merge / deploy announcements is skipped). `GET /api/search?mode=hybrid&kinds=decision,handoff` fuses full-text (bm25) and cosine KNN with Reciprocal Rank Fusion, weighting decisions, handoffs, documents and project notes above tasks and chatter; agents use it through the MCP tool `recall`. Without the `llm` service (or with `AWM_EMBED=off`, or when the model is down) nothing breaks: search is full-text only and `hybrid` / `recall` answer with `mode: "fts"`. `GET /api/health` shows `embeddings {enabled, model, ready, pending, embedded}`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `AWM_EMBED` | `auto` | `auto` / `on`: embed when sqlite-vec loads (`on` logs model problems as warnings); `off`: FTS only. |
| `AWM_EMBED_URL` | `http://llm:11434` | Ollama-compatible embeddings server (the compose `llm` service). |
| `AWM_EMBED_MODEL` | `bge-m3` | Embedding model (same variable as the `llm` service uses for its pull). |
| `AWM_EMBED_DIMS` | `1024` | Vector width of a new `search_vec` table; a model with another width recreates it and re-embeds everything. |
| `AWM_EMBED_TIMEOUT_MS` | `30000` | Timeout of one embedding request. |
| `AWM_EMBED_BATCH` | `16` | Texts per embedding request. |

## Web UI

- **Layout**: a sidebar with the global pages (**Projects** `/`, **Overview** `/overview`, **Inbox** `/inbox` with the open-question count, **Agents** `/agents`, **Users** `/users`) and the projects; a project opens on its tabs **Board** (`/projects/:id`, kanban with drag-and-drop; the "Group" menu splits it into swimlane rows by agent, priority, label or milestone, and dropping a card into another row sets that value), **List** (`/projects/:id/list`, rows with the filter pills and the activity aside), **Graph** (`/projects/:id/graph`, the `blockedBy` dependency graph with the critical path; drag from one task to another, or press Enter on a task's handle and then on the other task, to add a dependency; milestone filter, done tasks hidden unless "Show done"), **Milestones** (`/projects/:id/milestones`, progress per milestone and "Show tasks"), **Sprints** (`/projects/:id/sprints`), **Timeline**, **Metrics**, **Notes** (project notes + messages) and **Settings** (general fields, definition of done, templates, milestones, webhooks, GitHub, export and trash). On a phone the sidebar folds into a top bar. The List / Board choice is the route (no toggle to remember).
- **Inbox** (`/inbox`): every open question across projects in a two-pane view: pick a row, answer with an option or a note, or dismiss; the Answered tab keeps the history. The Overview's "need your input" tile and a task's question chip deep-link to it (`?question=<id>`).
- **Review gate** (Settings > Review gate, off by default): agents finish tasks with **In review** instead of Done; you approve them (with the Definition-of-Done items you verified) or send them back with a comment, which becomes a note and a direct message to the agent. Tasks waiting for you show in an In review Board column, the task page's review panel, the Overview and the Inbox **To review** tab. See [docs/CONTRACT.md](docs/CONTRACT.md#review-gate).
- **Cost**: the Metrics tab has a Cost card (the estimated USD of the window from the captured tokens: total, per agent, per model, top tasks, and the price table in use), and a task with priced subtask effort shows a Cost row in its properties; see docs/CONTRACT.md "Subtask effort".
- **Agents** (`/agents`): every registered agent with its state (live / idle / stale), current task, session length and last seen; orphaned tasks get a banner with Unassign.
- **Workers**: the Agents page has a Workers section (one row per `awm worker` slot with its host, state, current task and phase, and Pause / Stop buttons) and a worker runs card per task (attempts, outcome, PR link, log hint); task cards of a task a worker runs show a phase chip (worktree, agent, waiting, paused, push, review) that turns amber after 5 minutes without output. See [Workers](#workers-awm-worker).
- **Theme**: the sidebar footer button cycles System / Light / Dark (remembered per browser in `localStorage['awm.theme']`; System follows the OS setting live).
- **Search** (the sidebar search icon): a command palette that searches tasks, handoffs, subtasks, note entries, messages and project notes in every project (diacritics ignored, word prefixes, a task id finds that task) and matches project names; `GET /api/search?mode=hybrid` adds semantic ranking (see "Semantic search"). `↑` / `↓` move, `Enter` opens, `→` opens the selected task's actions: open, copy id, set the status or milestone, toggle labels; `Esc` goes back.
- The UI has no global keyboard shortcuts. Standard keyboard use works: Tab / Enter / Space on controls, `Esc` closes dialogs and cancels a pending Graph connection, Alt+Arrow keys move a focused Board card.

### View from your phone (LAN)

The UI ships a web app manifest and icons, so "Add to Home Screen" gives an "AWM" icon that opens the board full screen.

With the Docker setup see "Docker (zero-downtime updates)" > "Open the board on the LAN" instead. For `awm serve`:

1. Start the server on all interfaces or on your computer's LAN address: `pnpm awm serve --host 0.0.0.0` (or `--host 192.168.1.20`; your IP from `ipconfig` / `ip addr`). A wildcard bind accepts the machine's interface IPs as `Host`, so `http://<LAN-IP>:4000` works; host names such as `mybox.local` are still refused (DNS-rebinding guard).
2. A non-loopback bind requires an API token (see "Security notes"). On the first start the server generates one, saves it to `~/.awm/token` and prints a login link: `auth: UI: http://192.168.1.20:4000/#token=...`.
3. On a phone in the same Wi-Fi open that link (it logs in, sets a 30-day cookie and removes the token from the address bar), or open `http://<LAN-IP>:4000` and paste the token into the "This AWM server requires a token" form. Then use "Add to Home Screen" (iOS Safari: Share menu; Android Chrome: menu).

Caveats: the token travels in clear text over plain HTTP, so only do this on a network you trust (or use HTTPS, below). Over plain HTTP Chrome offers a home-screen shortcut rather than a full install, and notifications, Web Push and the offline mode are unavailable (browsers allow service workers only on HTTPS or `localhost`). The UI on the server machine itself (`http://localhost:4000`) and `pnpm dev` need no token.

### HTTPS, Web Push and offline mode

Over HTTPS (or on `localhost`) the built UI registers a service worker (`/sw.js`):

- **Web Push**: in the bell dialog, "Also when no AWM tab is open (Web Push)" subscribes this browser; the server then pushes the checked event kinds (needs input, blocked, done, ...) even with every AWM tab closed (or from the installed app on a phone). A click opens the task. The server's VAPID keys are generated on first start into `vapid.json` next to the database (`~/.awm/vapid.json`; in Docker `/data/vapid.json` on the volume, shared by both colours), or come from `AWM_VAPID_PUBLIC_KEY` / `AWM_VAPID_PRIVATE_KEY`. Set `AWM_VAPID_SUBJECT=mailto:you@example.com` if a push service (Apple) wants a real contact. `awm serve --no-push` / `AWM_PUSH=off` turns it off. The push messages go through the browser vendor's push service (Google, Mozilla, Apple), with the notification text end-to-end encrypted.
- **Offline**: the last answers of the board, list, Overview and the other read views are kept in the browser, so the installed app opens without a connection and shows a banner "Offline, data from ...". Nothing can be changed while offline; signing out clears the copy.

HTTPS for a LAN or remote board, either way:

- **Reverse proxy (recommended)**: terminate TLS in Caddy or nginx and forward to `awm serve` on loopback. With Caddy and a name that resolves to the machine (`board.example.com`, or a Tailscale `*.ts.net` name with its certificate):

  ```
  board.example.com {
      reverse_proxy 127.0.0.1:4000
  }
  ```

  Start AWM with `AWM_ALLOWED_HOSTS=board.example.com` (comma-separated; the DNS-rebinding / CSRF guards otherwise accept only `localhost` and IP literals as `Host` / `Origin`), `AWM_TOKEN_LOOPBACK=1` (the proxy reaches AWM from loopback, so without it every client through the proxy would skip the token) and `AWM_PUBLIC_URL=https://board.example.com` for links in webhook messages.
- **Built in**: `awm serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem` (env `AWM_TLS_CERT` / `AWM_TLS_KEY`) serves HTTPS itself, e.g. with a certificate from `mkcert` (install its root CA on the phone) or `tailscale cert`. In the Docker setup keep TLS in front of the Caddy `proxy` instead: the containers' health checks speak plain HTTP.

### Email

Set `AWM_SMTP_URL` (e.g. `smtps://user:pass@smtp.example.com`, or `smtp://...:587` for STARTTLS; percent-encode special characters in the user and password) and optionally `AWM_MAIL_FROM` (default `AWM <awm@localhost>`) to turn on the email channel; unset, every email control stays hidden and nothing is queued. The URL is a secret: it is read from the environment only and never logged (the startup line shows `mail: SMTP on (host:port, from ...)`). In Docker, export both before `node scripts/deploy.mjs` (`docker-compose.yml` passes them through). Then:

- each user adds an address at `/settings/notifications` (admins can set it on the Users page, or `awm user email <name> <addr>`) and sends a test mail from there;
- the `email` column of the notification settings mails the chosen events: close events are merged into one mail every 2 minutes, a question for you (needs input) is mailed at once;
- the "Project digest (email)" row opts into the project digest: every scheduled digest (and "Send now") is also mailed to the users who checked it, next to its webhook;
- admins see the outbox and its failures on the Users page and can retry a failed mail. Failed sends are retried after 1 min, 5 min, 30 min and 2 h; the log keeps 30 days. See [docs/CONTRACT.md](docs/CONTRACT.md#email).

## CLI reference

```
awm serve    [-p, --port <n>] [--host <addr>] [--db <path>] [--stale-after <min>] [--archive-after-days <n>] [--token <t>] [--no-auth] [--open] [--tls-cert <pem> --tls-key <pem>] [--no-push]
awm migrate  [--db <path>]
awm init     [targetDir] [--url <url>] [--hooks [stop|pretool|all|none]] [--statusline [none]] [--no-repo-settings] [--plugin-dir <path>] [--token [value] | --token-env [var] | --no-token] [--remove] [--check] [--force]
awm init     [targetDir] --git-hook [--url <url>] [--remove]     (git post-commit hook that runs `awm task link-commit`)
awm export   [project] [-f, --format <md|json>] [--since <date>] [--until <date>] [--subtasks] [--no-archived] [-o, --out <file>] [--db <path>]
awm export   [project] --all [-f, --format <json|csv>] [--scope all|open|done] [--documents] [--no-archived] [-o, --out <file>] [--db <path>]
awm backup   [-o, --out <file>] [--db <path>] [--force]
awm import   <file> [--db <path>] [-p, --port <n>] [-y, --yes]
awm purge    (--older-than <days> | --all) [--project <name|id>] [--dry-run] [--db <path>]
awm backfill-links [--dry-run] [--db <path>]
awm user add <name> [--role admin|member|viewer] [--email <addr>] [--url <board>] [--db <path>]   (prints the login link once)
awm user invite [--role admin|member|viewer] [--project <name...>] [--email <addr>] [--url <board>] [--db <path>]   (prints a single-use invite link once)
awm user list | link <name> | email <name> <addr|none> | deactivate <name> | activate <name>   [--db <path>]
awm user grant <name> <project> [--role member|owner] | revoke <name> <project> | access <project> [--visibility open|restricted]   [--db <path>]
awm task list    [--status <s>] [--all] [--json]          [--project <name|id>] [--url <url>]
awm task show    <id> [--json]                            [--project <name|id>] [--url <url>]
awm task claim   <id>                                     [--project <name|id>] [--url <url>] [--agent <id>]
awm task release <id> [--note <text>]                     [--project <name|id>] [--url <url>] [--agent <id>]
awm task done    <id> [--note <text>]                     [--project <name|id>] [--url <url>] [--agent <id>]
awm task note    <id> <text|-> [--subtask <subtaskId>]    [--project <name|id>] [--url <url>] [--agent <id>]
awm task link-commit [--rev <rev>]                        [--url <url>] [--token <t>]   (links a commit by [awm:<id>] / [KEY-12] / branch key; always exits 0)
awm task import  <file> [--format awm-json|csv|trello] [--map ...] [--status-map ...] [--delimiter <char>] [--skip-duplicates] [--preserve-timestamps] [--map-assignees] [--dry-run]   [--project <name|id>] [--url <url>]
awm task migrate <url> <project> [--remote-token <t>] [--scope all|open|done] [--no-archived] [--no-documents] [--skip-duplicates] [--preserve-timestamps] [--map-assignees] [--dry-run]   [--project <name|id>] [--url <url>]
awm status       [--json] [--verbose]                     [--project <name|id>] [--url <url>]
awm worker   [--project <name|id>] [--label <name>] [--root <dir>] [--base <branch>] [--concurrency <n>] [--model <m>] [--permission-mode <mode>] [--allowed-tools <l>] [--disallowed-tools <l>] [--max-turns <n>] [--max-budget-usd <usd>] [--max-attempts <n>] [--step-timeout <min>] [--run-timeout <min>] [--poll <sec>] [--pr github|none] [--setup <cmd>] [--plugin-dir <dir>] [--sandbox none|docker] [--sandbox-image <ref>] [--sandbox-network <name>] [--sandbox-proxy <url>] [--docker-bin <bin>] [--once] [--dry-run] [--set-review-gate] [--url <url>] [--token <t>]
awm --version
(every task / status command also takes --token <t>)
```

| Command | Description |
|---|---|
| `serve` | Start the server (REST API, MCP endpoint, web UI). `-p, --port <n>` port (env `AWM_PORT`, default 4000); `--host <addr>` interface to bind (env `AWM_HOST`, default `127.0.0.1`); `--db <path>` SQLite file (env `AWM_DB_PATH`, default `~/.awm/awm.db`); `--stale-after <min>` minutes without a call before an agent is marked stale and its open tasks orphaned (env `AWM_STALE_AFTER_MIN`, default 15; `0` disables staleness; otherwise at least 2); `--archive-after-days <n>` archive done tasks untouched for this many days, at start and hourly (env `AWM_ARCHIVE_AFTER_DAYS`, default 14; `0` disables it); `--token <t>` API token for `/api` and `/mcp` (env `AWM_TOKEN`, else the file `~/.awm/token`; generated there on the first non-loopback start; at least 16 printable characters); `--no-auth` turns the token off (env `AWM_AUTH=off`; prints a warning on a non-loopback bind); `--open` open the UI in the default browser. |
| `migrate` | Open the database, apply pending migrations and print a summary. `--db <path>` as above. (`serve` also migrates on start.) |
| `init` | Configure a project for AWM: merge `.mcp.json` and add or upgrade the agent protocol block in `CLAUDE.md`. `targetDir` defaults to `.`; `--url` is the MCP endpoint (default `http://localhost:4000/mcp`). `--hooks [sets]` also writes Claude Code hooks into `<targetDir>/.claude/settings.local.json` that run the plugin's hook scripts from this AWM checkout: `stop` (the default for a bare `--hooks`: state capture + Stop reminders), `pretool` (state capture + `git commit` reminder + commit auto-link + push gate + test results), `all` (every plugin hook), comma lists allowed, `none` removes them; put `targetDir` before `--hooks`. Plain re-runs refresh installed hooks (paths, `--url`). `--statusline [none]` adds the AWM statusline segment as a project-local `statusLine` entry in the same `.claude/settings.local.json` (`none` removes it; a statusLine of your own is never replaced). Unless `--no-repo-settings` is given, a missing `.claude/awm.json` is created with the plugin defaults (never overwritten). `--plugin-dir <path>` points at the `plugin/` directory when `awm` does not run from the checkout (env `AWM_PLUGIN_DIR`). `--remove` undoes everything init wrote (`mcpServers.awm`, the CLAUDE.md block, the AWM hooks and statusline, and a `.claude/awm.json` that still has the default values in the default key order; files left empty are deleted). `--check` only reports the block state (`missing`, `current`, `outdated`, `modified`, `newer`, `corrupt`) and the hooks state (`none`, `current`, `outdated`, or unverifiable), prints the statusline state and whether `.claude/awm.json` is absent, valid or invalid (both informational: the exit code ignores them), and writes nothing; exit 0 = current, 1 = `awm init` would fix it (block, or outdated hooks), 2 = needs attention. `--force` replaces a block written by a newer awm. A corrupt block (start marker without end, or two start markers) is never touched. For a server that requires a token: `--token-env [VAR]` writes `"Authorization": "Bearer ${VAR}"` (default `AWM_TOKEN`; Claude Code reads the variable when it starts; recommended, no secret in the file), `--token [value]` writes the token itself (without a value: the local `~/.awm/token`; prints a warning, keep that `.mcp.json` out of git), `--no-token` removes the header; re-runs without these flags keep the existing headers. `--check` also prints the token header state (informational). |
| `export` | Print a changelog of a project's done tasks (release notes), read straight from the database (no running server needed; a missing `--db` file is an error, never created). `project` = name (case-insensitive) or id, optional when the database has exactly one project. `-f, --format` `md` (default: grouped by completion day, UTC, newest first; agent in parentheses; short SHAs of linked commits; `_(n subtasks not done)_` markers) or `json` (the `ProjectChangelog` of the REST endpoint). `--since` / `--until` `YYYY-MM-DD` (inclusive UTC days) or ISO-8601 times, on the completion time. `--subtasks` lists each task's done subtasks; `--no-archived` leaves archived tasks out (included by default). `-o, --out <file>` writes the file (one line on stderr) instead of stdout. Same output as the web Export dialog. Example: `pnpm awm export AgentWorkingManager --since 2026-10-01 -o CHANGELOG-oct.md`. |
| `backup` | Write a consistent snapshot of the database, safe while the server runs (SQLite backup API through a read-only connection, so recent writes still in `awm.db-wal` are included). The copy is one self-contained file (`journal_mode=DELETE`, no `-wal`/`-shm`), checked with `integrity_check`, gzip-compressed when the output name ends in `.gz`, written to a temp file and renamed into place. `-o, --out <file>` (default `<db dir>/backups/awm-YYYYMMDD-HHmmss.db.gz`, i.e. `~/.awm/backups/`, or `AWM_BACKUP_DIR`; `.db` with `AWM_BACKUP_COMPRESS=off`; an explicit `--out` ending in `.db` writes a raw database); an existing file is refused unless `--force`. `--db <path>` as above; a missing database is an error (never created, never migrated). Prints `Backup written: <path> (<size>; N projects, M tasks)`; exit 1 on any error. See "Backup & restore". |
| `import` | Replace the database with a backup (a full replace, not a merge); `<file>` is a `.db` or a `.db.gz` (a gzip file, recognised by its content, is gunzipped to a temp file next to the database first). Stop the server first: it refuses while anything answers HTTP on `--port` (env `AWM_PORT`, default 4000; a 401 counts as running), and on Windows a still-open file fails the swap with "Is the server still running?". The backup is validated (SQLite, `integrity_check`, AWM tables; one from a newer AWM is refused), copied next to the database, migrated there if it is older, and only then swapped in; the current database is first saved as `<backup dir>/awm-pre-import-<timestamp>.db.gz` (if that fails, nothing changes) and its stale `-wal`/`-shm` are removed. Asks `[y/N]`; `-y, --yes` skips the question and is required when stdin is not a terminal. Afterwards restart `awm serve`; agents call `register_agent` again. |
| `purge` | Permanently remove trashed (soft-deleted) tasks and subtasks, read straight from the database (works with the server running or stopped; a missing `--db` file is an error). Exactly one of `--older-than <days>` (items deleted at least that many days ago; `30` is a sensible choice) and `--all` (the whole trash); `--project <name\|id>` limits it to one project; `--dry-run` only prints what would go. A purged task takes its subtasks, questions and notes history with it; its activity entries stay in the feed as plain text (no longer links), and each project gets one "purged N tasks and M subtasks" entry. Open browser tabs show the result on their next refresh. Prints one line per project and a total. |
| `task list` | Tasks of the current project, open ones (`todo`, `in_progress`, `blocked`) by default: `<id8>  <status>  <done>/<total subtasks>  <@agent>  <title>`. `--status` filters (comma list allowed, e.g. `todo,blocked`), `--all` lists every status (archived tasks excluded), `--json` prints the raw `TaskWithCounts[]`. |
| `task show` | One task: status, assignee, blockers, description, subtasks (with their full ids, for `note --subtask`), notes and handoff. `--json` prints the `TaskDetail`. |
| `task claim` | With an agent id (`--agent` / `AWM_AGENT_ID`): claims the task for that agent (assigns it, `in_progress`; 409 text such as `Task is held by <name> (last seen ...)` when a live agent holds it). Without one (a human): just sets it `in_progress` and leaves the assignee alone; refuses `done` / `blocked` tasks. |
| `task release` | Gives the agent's task back (unassigns; `in_progress` -> `todo`), optionally with a `--note`. Needs an agent id (a human unassigns in the web UI). |
| `task done` | Marks the task done; `--note` is appended first. Prints `warning: N subtasks still open` on stderr when some are (never blocks). A task that is already done is left alone. |
| `task note` | Adds a note entry to the task, or with `--subtask <subtaskId>` (full id, see `task show`) to that subtask. `-` reads the text from stdin, the safe way to pass multi-line text or quotes: `git log -1 --format=%B \| awm task note ab12 -`. |
| `task link-commit` | Links a git commit (`--rev`, default `HEAD`) to the task(s) named by `[awm:<taskId>]` / `[KEY-12]` markers in its message (all of them), else by the first task key in the branch name, sending subject, author and time as commit metadata. Prints one line per linked task, nothing without a marker, and always exits 0 (a warning on stderr when the server is down or the task unknown; 2 s timeout), so it is safe in a git hook. URL: `--url` > `AWM_URL` > `AWM_MCP_URL` > default. |
| `init --git-hook` | Not a separate command: `awm init [targetDir] --git-hook` writes only a `post-commit` hook (in `git rev-parse --git-path hooks`, merged into an existing hook inside a marker block, `chmod 755`) that runs `awm task link-commit --url "${AWM_URL:-${AWM_MCP_URL:-<url>}}"` quietly, so commits made outside Claude Code get linked; `--git-hook --remove` removes just that block (and the file when nothing else is left). |
| `status` | One line for a shell prompt: `awm <project>: 2 doing, 1 in review, 5 todo, 1 blocked` (zero parts left out; `idle` when nothing is open). Prints nothing and exits 0 when the server is down or no project matches (800 ms timeout); `--verbose` prints the reason on stderr instead. `--json` prints `{project, todo, in_progress, blocked, done}` (plus `in_review` for a project with the review gate). |
| `worker` | Run Claude Code on tasks you approved with the `ready-for-agent` label: claim, worktree, headless `claude -p`, push, PR, stop at In review (never merges or deploys). All flags and the `worker` key of `.claude/awm.json` are in "Workers (awm worker)". Exit codes: 0 ok (with `--once`: the task reached in_review), 1 failure, 2 usage error or failed preflight. |
| `--version` | Prints the server version and the agent protocol it speaks, e.g. `0.1.0 (protocol 37)`. |

Environment variables: `AWM_PORT`, `AWM_HOST`, `AWM_DB_PATH`, `AWM_STALE_AFTER_MIN`, `AWM_ARCHIVE_AFTER_DAYS`, `AWM_MAINTENANCE_HOURS` (database maintenance interval of `awm serve`, default 24, fractions allowed, `0` = off; see "Backup & restore"), `AWM_INBOX_BACKLOG_MINUTES` (how far back a newly registered agent's inbox reaches: messages older than this many minutes are read from the start, default 60, `0` = none; see docs/CONTRACT.md "Messages"), `AWM_MESSAGE_RETENTION_DAYS` (the leader's hourly sweep deletes agent broadcasts older than this, default 14, fractions allowed, `off` or `0` = keep them; human and direct messages are kept), `AWM_EVENT_RELAY=off` (no cross-process live events; see "Live updates across processes"), `AWM_BACKUP_DIR` (default directory of `awm backup` and of the import and board-restore safety copies, default `<db dir>/backups`), `AWM_BACKUP_COMPRESS` (`off` writes raw `.db` backups instead of gzip `.db.gz`, default on), `AWM_BACKUP_CRON` (scheduled backups of `awm serve`, default `0 3 * * *`, `off` disables), `AWM_BACKUP_TZ` (cron time zone, default the process zone), `AWM_BACKUP_KEEP` (newest files kept per group, default 14), `AWM_BACKUP_MAX_AGE_DAYS` (default 30), `AWM_BACKUP_COPY` (off-host copy: a directory or a shell command with `{file}`) and `AWM_BACKUP_COPY_TIMEOUT_SEC` (default 600, see "Backup & restore"), for logging `AWM_LOG_LEVEL` (`debug|info|warn|error|silent`, default `info`), `AWM_LOG_FORMAT` (`json|pretty`, default `pretty` on a terminal, else `json`) and `AWM_LOG=1` (access log of every HTTP request at `info`; see "Operations"), for request limits on `/api` and `/mcp` `AWM_MAX_BODY_BYTES` (max request body, default 1048576 = 1 MiB, `0` = off), `AWM_IMPORT_MAX_BYTES` (max body of `POST /api/projects/:id/import` only, default 10485760 = 10 MiB, `0` = off; that path gets the larger of the two caps), `AWM_RATE_LIMIT` (requests per client IP per window, counted separately for `/api` and `/mcp`, default 600, `0` = off), `AWM_RATE_WINDOW_MS` (default 60000) and `AWM_RATE_LIMIT_LOOPBACK=1` (rate-limit local clients too, i.e. loopback and `AWM_LOCAL_PEERS`; see "Security notes"), for outgoing webhooks `AWM_WEBHOOK_ALLOW_PRIVATE=1` (allow targets on loopback / private / LAN addresses, e.g. a self-hosted ntfy; off by default) and `AWM_PUBLIC_URL` (base URL for the task links in webhook messages, e.g. `http://192.168.1.20:4000`; default the server's own URL), for GitHub issues `AWM_GITHUB_TOKEN` (else `GH_TOKEN` / `GITHUB_TOKEN`, else `gh auth token`) and `AWM_GITHUB_REMOTE=1` (allow GitHub calls when bound to a non-loopback `--host`; off by default), for Web Push `AWM_PUSH=off` (same as `--no-push`), `AWM_VAPID_PUBLIC_KEY` + `AWM_VAPID_PRIVATE_KEY` (else the generated `vapid.json` next to the database, or `AWM_VAPID_FILE`) and `AWM_VAPID_SUBJECT` (default `mailto:awm@localhost`), for email `AWM_SMTP_URL` (`smtp://` / `smtps://user:pass@host:port`; unset = mail off) and `AWM_MAIL_FROM` (default `AWM <awm@localhost>`; see "Email"), for cost figures `AWM_MODEL_PRICES` (a JSON object of model-id prefix -> `{"input", "output", "cacheRead"?}` in USD per 1M tokens, e.g. `{"claude-sonnet-4": {"input": 3, "output": 15}}`, merged over the built-in prices; see docs/CONTRACT.md "Subtask effort"), for HTTPS `AWM_TLS_CERT` + `AWM_TLS_KEY` (PEM files, same as `--tls-cert` / `--tls-key`) and `AWM_ALLOWED_HOSTS` (comma-separated host names a reverse proxy serves the board under, added to the Host / Origin allowlist), for authentication `AWM_TOKEN` (the API token; also read by `awm task` / `awm status` and the plugin), `AWM_METRICS_TOKEN` (bearer token that may scrape `GET /metrics` only, see "Security notes"), `AWM_AUTH=off` (same as `--no-auth`), `AWM_TOKEN_LOOPBACK=1` (require the token from loopback clients too, e.g. behind a local reverse proxy or tunnel), `AWM_TRUST_PROXY` (comma-separated proxy addresses, CIDRs or `subnet`: their `X-Forwarded-For` / `X-Forwarded-Proto` are believed, unset = trust nobody), `AWM_LOCAL_PEERS` (comma-separated client addresses, CIDRs or `gateway`: count as local like loopback; see docs/CONTRACT.md#reverse-proxy) and `AWM_HOME` (directory of the `token` file and the hook state, default `~/.awm`), and for the `task` / `status` commands `AWM_URL`, `AWM_PROJECT`, `AWM_AGENT_ID`. Command-line options take precedence over env vars.

### Task commands from a terminal

`awm task ...` and `awm status` talk to the running server over REST (start it first with `pnpm serve`); they never open the database. The project is `--project` / `AWM_PROJECT` (name or id), else the project whose root path contains the current directory (deepest match wins, so sub-directories work), else the project named like the current folder; nothing is ever created. Task ids can be shortened to any unique prefix of at least 4 characters (the 8-character ids that `task list` prints always work). The server URL is `--url` / `AWM_URL` (default `http://127.0.0.1:4000`; a trailing `/mcp` is ignored, so the plugin's `AWM_URL` works as is). Against a server that requires a token the commands send `--token` / `AWM_TOKEN`, else the local `~/.awm/token` (so commands on the server machine work as is); a 401 says how to set it. Without an agent id, changes show up as "you (UI)"; with `AWM_AGENT_ID=<id>` (from an MCP `register_agent` result or the plugin's `~/.awm/sessions/*.json`) they are attributed to that agent and `claim` / `release` work like the MCP tools. Exit codes: 0 ok, 1 server-side error (its message on stderr), 2 usage error or server not reachable.

```bash
awm task list                         # open tasks of the project of this directory
awm task claim 4FSx                   # human: start it; with AWM_AGENT_ID: claim it
awm task note 4FSx "tests green"      # or: echo "multi-line" | awm task note 4FSx -
awm task done 4FSx --note "merged"    # warns when subtasks are still open
```

Prompt snippets (`awm status` starts in ~150 ms and talks to the server once, so prefer a prompt hook or a refresh interval over every keystroke):

```bash
# bash (~/.bashrc)
PROMPT_COMMAND='AWM_PS1="$(awm status 2>/dev/null)"'"${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
PS1='${AWM_PS1:+[$AWM_PS1] }'"$PS1"
```

```powershell
# PowerShell ($PROFILE)
$global:__awmPrompt = $function:prompt
function prompt { $s = awm status 2>$null; if ($s) { "[$s] " + (& $global:__awmPrompt) } else { & $global:__awmPrompt } }
```

```toml
# starship (~/.config/starship.toml)
[custom.awm]
command = "awm status"
when = true
format = "[$output]($style) "
```

To get a global `awm` command, run `pnpm build` and then `pnpm link --global` in `packages/server` (or call `node <AWM>/packages/server/dist/cli.js`); from the AWM root `pnpm awm <command>` works without linking.

From the AWM root, `pnpm awm <command>` is a shortcut for `node packages/server/dist/cli.js <command>`.

## Workers (awm worker)

`awm worker` runs Claude Code headless on tasks a human approved. The flow: you give a task the marker label (`ready-for-agent` by default) on the board -> the worker claims it -> a fresh git worktree on branch `awm/<task key or id>` (`-<attempt>` is appended from the second attempt; under `<root>/.claude/worktrees/awm-worker-<taskId>`, branched from `origin/<base>`) -> `--setup` -> `claude -p` (stream-json, with the AWM plugin in worker mode) -> the agent's gates (tests, handoff) -> push -> pull request (`gh pr create`, or none with `--pr none`) -> the task is **In review**. A human reviews and merges; the worker never merges and never deploys (`gh pr merge` and `node scripts/deploy.mjs` are denied by default).

Requirements: the project's **review gate** is on (`--set-review-gate` turns it on for you), the marker label exists in the project, `claude` (logged in) and the AWM plugin (`awm@awm`, or `--plugin-dir <repo>/plugin`) are installed, the root is a git checkout with an `origin` remote, and for pull requests `gh auth login` was done. The worker checks all of this first and exits with code 2 and a message otherwise; `--dry-run` runs the checks, lists the candidate tasks and writes nothing.

```bash
pnpm awm worker --project AgentWorkingManager --root . --concurrency 2 \
  --setup "pnpm install --frozen-lockfile && pnpm --filter @awm/shared build"
pnpm awm worker --once --pr none --model haiku      # one task, no PR, exit 0 when it reached in_review
```

Settings come from the flags, then the `worker` key of `.claude/awm.json` (same names in camelCase: `{"worker": {"concurrency": 2, "model": "sonnet", "setup": "pnpm install --frozen-lockfile && pnpm --filter @awm/shared build"}}`), then the defaults. For this repo use that `setup` line, since a fresh worktree has no `node_modules` and `@awm/shared` must be built first.

| Flag | Meaning (default) |
|---|---|
| `--project <name\|id>` | project (else `AWM_PROJECT`, else by `--root`) |
| `--label <name>` | marker label (`ready-for-agent`) |
| `--root <dir>` | repository the worktrees branch from (current directory) |
| `--base <branch>` | base branch on origin (`main`) |
| `--concurrency <n>` | parallel slots 1-8 (1); each slot is its own agent `worker-<host>-<n>` |
| `--model <model>` | Claude model of the run |
| `--permission-mode <mode>` | `auto` (default), `acceptEdits`, `default`, `plan`, `dontAsk`, `bypassPermissions` |
| `--allowed-tools <list>` / `--disallowed-tools <list>` | comma lists for `--allowedTools` (none) / `--disallowedTools` (`Bash(gh pr merge:*)`, `Bash(node scripts/deploy.mjs:*)`) |
| `--max-turns <n>` / `--max-budget-usd <usd>` | per-run limits (200 turns / none) |
| `--max-attempts <n>` | failed attempts before escalation (3) |
| `--step-timeout <min>` / `--run-timeout <min>` | minutes without progress (a subtask status update or a commit) / minutes of work per run (30 / 90); time spent waiting for an answer or paused does not count |
| `--poll <sec>` | seconds between polls (30) |
| `--pr <github\|none>` | open a pull request with `gh` (`github`) or only push the branch |
| `--setup <cmd>` | shell command run in each new worktree before the agent |
| `--plugin-dir`, `--claude-bin`, `--gh-bin` | plugin directory, `claude` and `gh` binaries |
| `--sandbox <none\|docker>` | where the Claude run and `--setup` execute: on the host (`none`) or in a container (`docker`, see "Sandbox (docker)"). Config `sandbox`, env `AWM_WORKER_SANDBOX` (`none`) |
| `--sandbox-image <ref>` | image of the docker sandbox. Config `sandboxImage`, env `AWM_WORKER_SANDBOX_IMAGE` (`awm-worker:local`) |
| `--sandbox-network <name>` | docker network of the sandbox; unset = the default bridge (no egress limit). Config `sandboxNetwork`, env `AWM_WORKER_SANDBOX_NETWORK` |
| `--sandbox-proxy <url>` | HTTP(S) proxy the sandbox uses (`HTTP_PROXY` / `HTTPS_PROXY`). Config `sandboxProxy`, env `AWM_WORKER_SANDBOX_PROXY` |
| `--docker-bin <bin>` | docker CLI binary (`docker`). Config `dockerBin`; no env var |
| `--once`, `--dry-run`, `--set-review-gate` | one task and exit, checks only, turn the review gate on |

Permissions: the headless run uses Claude Code **auto mode** (`--permission-mode auto`, a classifier approves or blocks each action) by default. There is no tool allowlist by default; `--allowed-tools` narrows what may run without a prompt, and `--disallowed-tools` always wins. If your `claude` or model does not support `auto`, use `--permission-mode acceptEdits` (file edits only, other tools need an allowlist).

Timeouts, retries and limits: a run that exceeds the step or run timeout, crashes or ends without a hand-off counts as a failed attempt; the task goes back to `todo` and is retried (a failure note is on the task). After `--max-attempts` failed attempts the task is **escalated**: set to `blocked` with the last worktree kept for debugging. When the agent asks a question (`ask_human`) the run waits and is resumed (`--resume`) with your answer. A Claude usage limit sleeps until the reset time and is not counted as an attempt.

Control from the board: on the Agents page, **Pause** parks a worker slot after its current step (the run is resumed later), **Stop** ends the run and the slot. SIGTERM / SIGINT (Ctrl+C) stop the child and requeue the task (run outcome `interrupted`, task back to `todo`); a second signal exits at once. Stream logs of every run are in `~/.awm/worker/logs/<taskId>-<attempt>.jsonl` (`$AWM_HOME/worker/logs`).

**Security.** With the default `--sandbox none` the worker runs commands chosen by a model on your machine, with your user's files, network and credentials (git, `gh`, SSH keys, env vars). The git worktree isolates branches only, not the host: it is not a sandbox. `--sandbox docker` runs the Claude session and `--setup` in a disposable container instead (see "Sandbox (docker)"; it is not a full isolation either). Only label tasks you wrote or read yourself (task text is the prompt), keep `bypassPermissions` for a disposable VM or container, and prefer a dedicated low-privilege checkout and token. Review every pull request before merging; the worker cannot merge for you.

### Sandbox (docker)

`--sandbox docker` runs the headless Claude session and the `--setup` command inside a container, so the commands the model chooses do not run with your host's files and SSH keys. The rest of the flow is unchanged: preflight, the board API and heartbeats, `git fetch`, the push check, the stream logs and the watchdog stay on the host (the agent's own push and `gh pr create` run in the container).

In docker mode the task checkout is **not a git worktree** but a `git clone --shared --no-checkout` of the repository (made by the worker on the host, at the same path `<root>/.claude/worktrees/awm-worker-<taskId>`), with origin set to the repository's origin and the branch checked out from `origin/<base>`. The clone borrows its objects from the repository's object database, `<git common dir>/objects` (git alternates; `<root>/.git/objects` for a normal checkout), which is mounted **read-only**. The container owns the clone's `.git` completely and has no write access to the host repository, so hooks or config it writes can never run on the host. The host does not run git in the clone after a container touched it: the "pushed?" check asks origin from `<root>`, the "commits ahead" check runs in a throwaway container (`--network none`, no secrets), and cleanup is `rm -rf`.

| Moves into the container | Stays on the host |
|---|---|
| `claude -p` (the run and `--resume`) | preflight, board API, heartbeats, runs and phases |
| `--setup` (install scripts, native builds) | `git fetch` and the clone / `rm -rf` of the checkout |
| the clone, bind-mounted at the same absolute path (read-write); the agent's push and `gh pr create` | the post-session `remoteHasBranch` check (from `<root>`) |
| the repository's `objects` dir (`<git common dir>/objects`, read-only, for the clone's alternates) | stream logs (`~/.awm/worker/logs`), the watchdog, Pause / Stop |
| a per-task `HOME` under `$AWM_HOME/worker/sandbox/<taskId>/home` | your host `~/.claude`, `~/.gitconfig`, `~/.ssh` (not mounted) |
| the AWM plugin directory (read-only, session only) | `--claude-bin` and `--gh-bin` (the image's `claude` and `gh` are used; both ignored in docker mode) |

The container runs as the worker's uid:gid with all capabilities dropped, `no-new-privileges`, and a pids limit. The `--setup` container gets only `HOME`, the git settings, `GH_TOKEN` and the proxy variables (no Claude or board credentials, no plugin). The Claude session sees only what the worker passes: the environment is an allowlist, never the host environment, and secrets go with `-e NAME` so they stay out of the command line (their values are in the docker CLI's environment).

**Image.** Build it once from the repo (the context is `deploy/`; pin the Claude Code version if you want reproducible runs):

```bash
docker build -f deploy/Dockerfile.worker -t awm-worker:local deploy
docker build -f deploy/Dockerfile.worker --build-arg CLAUDE_CODE_VERSION=<version> -t awm-worker:local deploy
```

The image has Node (the root Dockerfile's major), git, `gh`, `python3`, `make` and `g++` (for `--setup`), `corepack` (pnpm) and `@anthropic-ai/claude-code`. It holds no credentials and no AWM code.

**Credentials.** Each one is passed as an environment variable from the host:

- Claude: `ANTHROPIC_API_KEY`, or `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` (preflight requires one of them). The Claude login of the host is not used.
- GitHub (required with `--pr github`): `GH_TOKEN`, else `GITHUB_TOKEN`, else the output of `gh auth token`. The container's `gh` and git use it.
- git over HTTPS: `github.com` URLs are rewritten to HTTPS and authenticated with that token (`gh auth git-credential`). No SSH keys reach the container; a repo that needs SSH for another host will not push from the container.
- The board: the worker's `AWM_*` variables, including `AWM_TOKEN`.

**Network.** The default is the Docker bridge (`--sandbox-network` unset): the container can reach any host, so only the filesystem and the credential exposure are limited. To limit egress, use an internal network and an allowlisting proxy shipped in `deploy/`. Docker has no per-domain egress rules, so the proxy does the filtering:

```bash
docker compose -f deploy/docker-compose.worker-sandbox.yml up -d    # internal network awm-sandbox + proxy awm-worker-egress:8888
awm worker --sandbox docker --sandbox-network awm-sandbox --sandbox-proxy http://awm-worker-egress:8888
```

The allowlist is `deploy/worker-egress-allow.txt` (GitHub, the Claude API, `registry.npmjs.org`; restart `egress` after an edit). Add the board's LAN address there (`^192\.168\.1\.22$`, for example). Board URL caveats:

- On the default bridge a `localhost` / `127.0.0.1` board URL is rewritten to `host.docker.internal`, which the board's Host guard rejects (403 "Forbidden host") unless the board is started with `AWM_ALLOWED_HOSTS=host.docker.internal`. The board must also listen beyond loopback (`awm serve --host 0.0.0.0`, with `AWM_TOKEN` set), since the container reaches the host through the docker gateway.
- The internal network has no route to the host, so with `--sandbox-network` the board must be reached at its LAN address: pass `--url http://<lan-ip>:<port>` to the worker (so `AWM_URL` / `AWM_MCP_URL` in the container carry it), and allow that host in the allowlist. The proxy tunnels (`CONNECT`) only to ports 443 and 4000, so a board on another port needs `ConnectPort <port>` added in `deploy/worker-egress-tinyproxy.conf` and a rebuild of the egress image (the hooks and the MCP client use `NODE_USE_ENV_PROXY=1`, which tunnels plain-http URLs with `CONNECT`). `NO_PROXY` in the container is `localhost,127.0.0.1` only, so a board at a LAN address always goes through the proxy.
- `--root` may be the main checkout or a linked git worktree: the worker resolves the object database with `git rev-parse --git-common-dir` and mounts `<common dir>/objects` read-only. The preflight fails early when `--root` is not a git repository with an object database.

**Verified (AWM-502).** On a real Docker daemon, with a stub `claude` (no Claude credential was available): both images build; one task per `--pr none` / `--pr github` ran end to end (shared clone with read-only alternates, HTTPS push through `gh auth git-credential`, `gh pr create`, the `ahead` container, `--resume` with the per-task HOME, cleanup, task in `in_review`). With `--sandbox-network` and `--sandbox-proxy`, from the container on an internal network: `git ls-remote` and push, `gh api user`, `api.anthropic.com` and `registry.npmjs.org` pass; `example.com` and look-alike hosts (`github.com.example.com`) are refused (403), direct egress fails (no DNS), comment and blank lines in the allowlist are ignored, and the board at its LAN address answers through the proxy (the stub's `curl` with lowercase `http_proxy`, and `node` fetch of `/api/health` and `/mcp`). **Not verified:** the real `claude -p` inside the container (model calls, the plugin's hooks and MCP session under a real Claude Code run); no Claude credential was available.

**Trade-offs.**

- The container cannot write to the host repository (`.git/objects` is read-only and the checkout is a separate clone), but everything in the clone is the container's: unpushed commits live only there, and a failed run's clone is kept only on escalation. Work that reached `origin` is recoverable from there.
- On the default bridge the container reaches whatever the network allows, including the LAN and the board. Only `--sandbox-network` with the proxy limits that.
- The container sees the tokens it is given (the Claude credential, the GitHub token, the board token) and can use them for anything they allow. Use a token scoped to the repo.
- The allowlist is by host name only; it does not inspect what is sent to an allowed host.
- Native modules from `--setup` are built for the image (Linux, glibc, Node of the image), not for the host; a checkout made by `--sandbox none` later needs its own `--setup`.
- Docker, the image and the proxy add start-up time per run and disk use (the image, the per-task `HOME`, the build cache).
- The worker's own preflight checks the Docker daemon, the image, the credential, the plugin directory and (with `--pr github`) the GitHub token; a missing piece exits with code 2 like the other checks.

## Using it from another project

### Claude Code plugin (recommended)

The `awm` plugin (in [`plugin/`](plugin/README.md)) provides the MCP server config, tracking hooks and nine skills, for every project, with no files written to your repos. The AWM repo root is a local plugin marketplace:

```bash
claude plugin marketplace add C:\path\to\AgentWorkingManager
claude plugin install awm@awm
```

(In a session: `/plugin marketplace add C:\path\to\AgentWorkingManager`, then `/plugin install awm@awm`.) Start the server (`pnpm serve`) before starting Claude Code. The plugin's MCP server points at `http://127.0.0.1:4000/mcp`; for another port or machine set `AWM_MCP_URL` (and `AWM_TOKEN` for a remote board) in the environment Claude Code starts in, which the hooks follow too, or use `awm init --url ...` below.

What the hooks do:

- **SessionStart**: sends a heartbeat for the session's agent (if it has one), then injects the project notes (first ≤1,500 chars) and the project's open tasks (matched by folder name / `rootPath`; orphaned ones and ones waiting on your answer, `[needs input: N]`, are marked), the project's task template names (when it has any), its Definition of Done items with ids (when it has one), a "Review gate" line and the tasks in review (when the project has the gate), a short protocol reminder and, on resume, the task you were working on and an inbox line when the agent has unread messages; a one-line warning if the server is down, a `AWM plugin vX (protocol N); server vY (protocol M).` line and a warning if the server and the plugin speak different protocol versions (`GET /api/meta`).
- **PostToolUse (AWM tools)**: remembers the session's `agentId`, project and current task in `~/.awm/sessions/<session_id>.json`.
- **PostToolUse (TodoWrite / TaskCreate / TaskUpdate)**: mirrors Claude's own task list onto the current task's subtasks (`PUT /api/tasks/:id/subtasks/sync`, attributed via `x-awm-agent-id`).
- **PreToolUse (Bash `git commit`)**: reminds Claude (at most every 10 min) to update the current task's subtasks before committing; never blocks or changes permissions.
- **PostToolUse (Bash `git commit`)**: links the new commit (full SHA + changed files from `git show --name-only`) to the task named by an `[awm:<taskId>]` marker in the message, else the session's current task (`POST /api/tasks/:id/links` with the session's agent), so agents need no `add_links` call for their own commits; best effort, silent on failure.
- **UserPromptSubmit**: on every prompt, a heartbeat, the inbox and the current task; registers the agent if the session has none, and adds one line of context (agent, current task, step in progress).
- **PreToolUse (every tool)**: the pause gate; while a human has paused the agent or asked it to stop on the board, every tool except the AWM MCP tools is denied.
- **PreToolUse (Bash `git push`, `gh pr create`, `gh pr merge`)**: the push gate; checks the current task (open subtasks, Definition of Done, tests, second-model review, per the project's gates) and warns or blocks.
- **PostToolUse (Bash test commands)**: parses the test runner's summary and adds a note with the counts to the current subtask or task.
- **SubagentStart / SubagentStop** (and `PreToolUse` on `Agent` / `Task` / `SubagentHandback`): registers a delegated subagent with its role or gives it a subtask, and records its final report on that subtask.
- **Notification**: a desktop toast when an open question for the human is waiting.
- **Stop**: sends a heartbeat for the session's agent (keeps it from being marked stale); if every subtask of the current `in_progress` task is done, asks once per task for the handoff (`update_task` `done` + `summary {changed, files, remaining}`, or `add_subtasks` for remaining work); otherwise, if the current task is `in_progress`, has no open questions and no activity for 10 min (server-written `task.orphaned` and human `question.answered` rows do not count), asks Claude once (at most every 30 min) to record progress before stopping; when the agent has unread AWM messages, asks it once per newest unread message to call `read_messages` (both in one reminder when both apply).
- **Stop (version check)**: after `update_task` finishes a task, the next Stop compares the running plugin, the installed plugin (`installed_plugins.json`) and the server (`/api/meta`) and, once per distinct change, asks Claude to run `/awm:awm-update`.
- **PreCompact**: appends a note with the latest todo snapshot to the current task before the context is compacted.

Skills: `/awm:awm-start` (register, show open tasks, pick one and start its first open subtask), `/awm:awm-plan` (turn a description into a task with a 3–12 step subtask plan and begin) and `/awm:awm-update` (after a finished task: compare the running and installed plugin with the server and the project's CLAUDE.md block, say what to update, refresh usage). `/awm:awm-handoff` (draft and file the handoff summary from git), `/awm:awm-review` (review the task's diff and file findings as subtasks), `/awm:awm-resume` (rebuild a task's context), `/awm:awm-ask` (ask the human on the board and wait, with a desktop toast), `/awm:awm-delegate` (give a subagent its own task or subtask and a role, then read its handoff) and `/awm:awm-orchestrate` (run a milestone, an epic's children or a task list through parallel `awm:orchestrator` subagents in worktrees, with a shared brief, a merge + deploy lock and slot refills). The `/awm:monitor` pane shows the task, the session and the subagents live (see "Monitor pane" in the plugin README). Optional: a statusline segment (`awm init --statusline`) and per-repo settings in `.claude/awm.json`. Hooks never block a session on errors; set `AWM_DEBUG=1` to see why something was skipped. Details: [plugin/README.md](plugin/README.md).

### Manual setup with `awm init`

The manual alternative to the plugin writes a project-scoped `.mcp.json` and a protocol block into the project's `CLAUDE.md`, the repository settings file `.claude/awm.json`, and optionally the plugin's hooks and statusline segment (no skills):

1. Start AWM (`pnpm serve`). **The server must be running before you start Claude Code in the target project**, otherwise the MCP connection fails at startup.
2. Wire the project up:

   ```bash
   node <path-to-awm>/packages/server/dist/cli.js init /path/to/repo
   # or, from the AWM root:  pnpm awm init /path/to/repo
   # non-default port:       ... init /path/to/repo --url http://localhost:4555/mcp
   # with hooks:             ... init /path/to/repo --hooks            (or --hooks pretool / --hooks all)
   # with statusline:        ... init /path/to/repo --statusline     (--statusline none removes it)
   # without .claude/awm.json: ... init /path/to/repo --no-repo-settings
   # commit hook only:      ... init /path/to/repo --git-hook        (--git-hook --remove removes it)
   # remote server + token:  ... init /path/to/repo --url http://192.168.1.20:4000/mcp --token-env   (then set AWM_TOKEN)
   # undo everything:        ... init /path/to/repo --remove
   ```

   `init` is idempotent and writes the following:

   - `.mcp.json` (merged; other servers and keys are preserved, only `mcpServers.awm` is set):

     ```json
     {
       "mcpServers": {
         "awm": { "type": "http", "url": "http://localhost:4000/mcp" }
       }
     }
     ```

   - a block in `CLAUDE.md` between `<!-- awm:start protocol=37 -->` and `<!-- awm:end -->` (created, appended, or replaced in place) containing the agent protocol below. The marker records the [protocol version](#protocol-versions) the block implements; older blocks (including the unversioned `<!-- awm:start -->`) are upgraded in place.

   - with `--hooks`: AWM entries in `.claude/settings.local.json` (merged; other settings and hooks are kept), e.g.

     ```json
     { "hooks": { "Stop": [ { "hooks": [ { "type": "command", "timeout": 10,
         "command": "node \"C:/path/AgentWorkingManager/plugin/hooks/scripts/stop-reminder.mjs\" --awm-source=init" } ] } ] } }
     ```

     They run the same scripts as the plugin, straight from this checkout (generated from `plugin/hooks/hooks.json`), so script changes apply immediately; the `--awm-source=init` suffix marks them as AWM's (re-runs replace them, `--hooks none` / `--remove` delete them). A non-default `--url` adds `--awm-url=<origin>` for the hooks' REST calls. The file is machine-specific (absolute paths): keep it out of git (init warns when `.gitignore` does not mention it). Using both the plugin and init hooks is safe: duplicate runs of the same hook are deduplicated (`AWM_DEDUPE_MS`, see [plugin/README.md](plugin/README.md#installed-via-awm-init---hooks)). New hooks load in a new Claude Code session.

   - with `--statusline`: a project-local `statusLine` entry in `.claude/settings.local.json` that runs the plugin's `statusline/awm-status.mjs` from this checkout (`AWM ▸ <task> · 3/7 · ?1 · stale in 12 min`, empty when the server is down). It overrides a statusLine in `.claude/settings.json` or `~/.claude/settings.json`; a statusLine that is not AWM's (no `--awm-source=init` marker) is never replaced, init warns instead. `--statusline none`, `--remove` delete it, `--check` reports it. See [plugin/README.md](plugin/README.md#statusline).

   - `.claude/awm.json`, unless `--no-repo-settings` is given: the per-repository settings of the plugin (`autoClaim`, hook switches, `staleReminderMin`, `defaults.template` / `defaults.milestone`, optional `project`), created with the defaults when missing and never overwritten; commit it to share the settings. `--remove` deletes it only when it has the default values in the default key order (whitespace and a leading BOM do not matter); `--check` reports whether it is absent, valid or invalid (informational). See [plugin/README.md](plugin/README.md#repo-settings-claudeawmjson).

   - with `--git-hook` (on its own: nothing else is written): a `post-commit` hook in the repository's hooks directory (`git rev-parse --git-path hooks`, so linked worktrees share it and an existing `core.hooksPath` is honoured; `core.hooksPath` is never set). It links commits made outside Claude Code (a terminal, another editor or a git GUI) to their task by running `awm task link-commit`: every `[awm:<taskId>]` / `[AWM-12]` marker of the message, else the task key in the branch name (`feat/AWM-12-login`). The hook is a marker-delimited block (`# >>> awm post-commit >>>` ... `# <<< awm post-commit <<<`) merged into an existing hook, never overwriting it; re-runs replace the block. It calls the built `packages/server/dist/cli.js` of this checkout with the board URL from `--url` (else env `AWM_URL` / `AWM_MCP_URL` at install time; `AWM_URL`, then `AWM_MCP_URL` override it when the hook runs), discards its output and never fails or blocks a commit (2 s timeout; nothing happens when the board is down). A token comes from `AWM_TOKEN` or `~/.awm/token`. Inside Claude Code the plugin links the same commits too; duplicates are ignored. `--git-hook --remove` removes only the block (and the file when nothing else is left). A plain `--remove` (without `--git-hook`) leaves the hook alone.

   - with `--token-env` / `--token`: `"headers": { "Authorization": "Bearer ${AWM_TOKEN}" }` (or the literal token) on `mcpServers.awm`, for a server that requires a token (see "Security notes"); later runs keep it unless `--no-token` is given.

3. Start Claude Code in that project and approve the project-scoped `awm` MCP server when prompted.

Manual alternative (no files written to the repo):

```bash
claude mcp add --transport http awm http://localhost:4000/mcp
```

(For a remote server that requires a token add `--header "Authorization: Bearer $AWM_TOKEN"`.)

### Agent protocol (what the CLAUDE.md block tells the agent)

1. If the session context says the AWM plugin registered you ("You are registered on the AWM board as agent ..."), reuse that `agentId` and `projectId` and skip `register_agent`. Otherwise (no plugin, or an AWM call says the agent is unknown) call `register_agent` with `name` = an agent name unique to the session (step 11), `project` = the repository name (the main checkout's folder name, also inside a git worktree), `rootPath` = the main checkout's path, `repoUrl` = the output of `git remote get-url origin` (omit when none) and `protocolVersion` = `37`; it is idempotent (same `name` + `project` = same `agentId`), so calling it again is harmless. Keep the `agentId` and pass it to every later AWM call. If the result contains `protocolNotice`, tell the user once (the block may be outdated; `awm init` refreshes it). Read `projectNotes` in the result (call `get_project_notes` if `truncated` is true) and follow them: they hold the project's durable decisions and conventions. Follow `decisions` too: the project's accepted decisions (`ADR-<n>` lines, newest first; call `list_decisions` if `truncated` is true).
2. Before working, call `claim_task` on a task from the `register_agent` result (`claimableTasks`, which lists only tasks with `isReady: true`, including `orphaned: true` tasks whose agent stopped responding), or call `create_task` with a short `subtasks` plan (one subtask per concrete step). `claimableTasks` lists your own tasks first, then the others by priority (`p0` urgent, `p1` high, `p2` normal, `p3` low): take the highest-priority ready task. If `claim_task` fails, the task is taken or not ready: pick another. Never take a task by setting `assignedAgentId`. A task with `isReady: false` waits on the tasks listed in its `blockedBy`; do not start it until they are done. If a new task must wait for another task, pass that task's id in `blockedBy`. Read `recentHandoffs` in the `register_agent` result, the `summary` of the task (`get_task` / `claim_task`) and `dependencyHandoffs` (`claim_task`): they say what previous agents did and left open. If `register_agent` lists `templates`, add `template: "<name>"` to `create_task` to append that project's standard steps (e.g. tests, docs) after your own `subtasks` (`list_templates` shows them). Task lists (`claimableTasks`, `list_tasks`) carry `hasNotes` instead of the notes text: read a task's notes, `noteEntries` and `documents` with `get_task` (`claim_task` returns them too). `create_task`, `create_tasks` and `update_task` take `priority` (default `p2`): set it when the user states urgency; do not inflate it. They also take `labels`: names from the `register_agent` result's `labels` (`list_labels` shows them; `list_tasks` `label` filters by one); `update_task` `labels` replaces the task's whole set, so include the labels to keep. Never invent a label (an unknown name fails); call `set_label` only when the user asks.
3. Set a subtask to `in_progress` before starting it and to `done` right after finishing it (`update_subtask`).
4. If stuck, set the subtask or task to `blocked` and explain why with `add_note`.
5. If you need a decision or information only a human can give, call `ask_human` with the `taskId` (one clear question; add `options` for a short choice; add `toUser` = a name from `register_agent` `users` to ask one person, omit it to ask anyone). Then call `wait_for_answer` (repeat while it times out) or continue with other steps and read the answer later with `get_task`. Call `cancel_question` if you no longer need it. Do not use `blocked` for questions.
6. After each commit, call `add_links` with the commit SHA (and the main files you changed, as repo-relative paths) on the task, or on the subtask via `subtaskId`. Links append and are de-duplicated; `get_task` shows them. The AWM plugin links commits and the PRs of `gh pr create` / `gh pr merge` itself; a PR opened or merged another way (e.g. the GitHub MCP): call `add_links` with `prs: [url]` on the task (task-level only, never with `subtaskId`).
7. When the work is complete, call `update_task` with `status: "done"` and `summary: {changed, files, remaining}` (`changed`: what you did in 1-3 sentences; `files`: paths you created or edited, relative to the repo root, also linked to the task; `remaining`: follow-ups or known issues, `""` if none). The next agent reads it. Also pass `dodConfirmed` = the ids of the project's Definition-of-Done items (`definitionOfDone` in the `register_agent` / `get_task` result) that you actually verified. Never confirm an item you did not check; explain unmet items in the notes (unconfirmed items do not block, the result then has `dodWarning`). Pass the same `summary` when you hand off unfinished work. If `register_agent` returns `reviewRequired: true` (the project's review gate), finish with `status: "in_review"` instead of `"done"` (same `summary` and `dodConfirmed`; `"done"` from an agent is rejected): a human approves the task or sends it back to `in_progress` with a note and a direct message to you (`read_messages`, rework, `in_review` again). Leave tasks in review alone. Before finishing, tick each acceptance criterion (`criteria` in `get_task`) you actually verified with `update_criterion` `done: true`; unticked ones only warn (`criteriaWarning`), unless the project's `requireCriteria` (in the `register_agent` result) is on: then `done` / `in_review` is rejected until they are ticked.
8. If you stop without finishing, call `release_task` with a short `note` on where you left off.
9. Messages: if `register_agent` reports `unreadMessages` > 0, call `read_messages` (page with `cursor` while `nextCursor` is set) and follow instructions from a human (`fromAgentId: null`; `fromName` is their user name, or null). Call `read_messages` again before picking a new task. Use `post_message` (no `toAgentId` = everyone; `liveAgents` lists the other agents) to say what you are changing or have finished when other agents may be affected; one or two sentences. Comments: tasks have a discussion thread (get_task `comments`, list_comments). A direct message saying you were mentioned in a comment is addressed to you: read the thread and reply with add_comment (`@name` notifies a person or agent). Use comments to talk to people; add_note stays the progress log.
10. Always pass `agentId`: it is your heartbeat. After ~15 min without an AWM call you are marked stale and your open tasks show `orphaned: true`, so other agents may claim them; your next call clears it. After a long pause, check with `get_task` that your task is still assigned to you. Keep notes short and factual.
11. Use an agent `name` unique to each concurrent session (e.g. `claude-code-3f2a9c`); same-name agents in a project share one `agentId`.
12. When you make a project-wide decision (architecture, technology, a convention chosen over alternatives), propose it with `propose_decision` (`title`, `context`, `decision`, `consequences`, `taskId`; `supersedes` = the number of the accepted decision it replaces). The human accepts or rejects it on the board, and accepted decisions reach every agent in `register_agent` `decisions`. Do not wait for the verdict, and never contradict an accepted decision: propose one that supersedes it. When you learn a smaller convention future sessions need, record it with `set_project_notes` and `mode: "append"` (one or two sentences; task progress belongs in task notes and the handoff `summary`). Use `mode: "replace"` with `baseVersion` from `get_project_notes` only to condense or correct the notes.
13. Write task descriptions, notes (`update_task`, `update_subtask`, `add_note`), the handoff `summary` (`changed`, `remaining`) and `release_task` notes in Markdown (GFM); the board renders it: short paragraphs, `-` lists for enumerations, backticks for paths, commands, ids and SHAs, fenced code blocks for multi-line code or output. Titles stay plain text.
14. Long Markdown (over ~2000 characters, or an existing `.md` file such as a spec, plan or report) does not go into tool arguments: attach it to the task as a document (`attach_document`, or the plugin script `awm-doc.mjs` for files) and mention the document in a short note. `add_note` is for short progress notes; each call is one entry.
15. `claim_task` may return `wipWarning` (you now hold more `in_progress` tasks than the project's WIP limit; it never blocks the claim): finish a task or `release_task` one before claiming more, and tell the user if you cannot.
16. `register_agent` takes an optional `role` (`planner`, `implementer`, `reviewer`, `other`; omitted = keep the stored one); `list_tasks` `role` filters tasks by their agent's role. To hand work to a subagent, use the plugin skill `/awm:awm-delegate` (its own task or a subtask of yours, a role and a short brief; read its handoff with `get_task` when it is done). If your prompt has an `AWM-Delegate: task=<id> [subtask=<id>] role=<role>` line, you were delegated: register with that role (unless the plugin registered you), work only on that task or subtask and finish it as your brief says.

17. A human can pause you or ask you to finish and hand back from the board: results of calls with your `agentId` then carry `agentControl` (and `register_agent` returns `paused` / `stopRequested`). `agentControl.paused`: finish the current call, start no new work and claim nothing (`claim_task` fails), tell the user and wait until a human resumes you. `agentControl.stopRequested`: record your state (`update_subtask` / `add_note`), hand the task back with `release_task` and a note and close this turn.

### Protocol versions

The protocol above is **AWM protocol v40** (`AWM_PROTOCOL_VERSION` in `@awm/shared`). Every copy of it is tagged: the MCP instructions (always current, served by the server), the CLAUDE.md marker `<!-- awm:start protocol=38 -->`, and the plugin's `PROTOCOL_VERSION`. Agents pass `protocolVersion` to `register_agent`; on a mismatch the result carries a one-line `protocolNotice` for the user, and the plugin's SessionStart hook compares its version with `GET /api/meta`. Nothing is ever rejected over a version mismatch.

Upgrading to protocol 28 / plugin 0.36.0 (named users):

- Rebuild and restart AWM first (`node scripts/deploy.mjs`): migration `0034_users` adds the `users` table and nullable user columns (expand-only, no planned stop). A server with a token turns it into the bootstrap admin at start.
- Update the plugin, then `/reload-plugins` or a new session: agents learn `ask_human` `toUser` and that a human message has `fromAgentId: null` with the user name in `fromName`.
- Repos set up with `awm init`: run `awm init <repo>` to refresh the CLAUDE.md block.

Upgrading to protocol 24 / plugin 0.32.0 (agent roles and `/awm:awm-delegate`):

- Rebuild and restart AWM first (`node scripts/deploy.mjs`): migration `0031_agent_role` adds one nullable column (`agents.role`), so the blue/green deploy needs no planned stop.
- Update the plugin, then `/reload-plugins` or a new session: 0.32.0 adds the `/awm:awm-delegate` skill and lets the `SubagentStart` hook register delegated subagents with their role. No new hook events.
- Repos set up with `awm init`: run `awm init <repo>` to refresh the CLAUDE.md block (step 16).

Upgrading to protocol 23 / plugin 0.31.0 (plugin hooks; details in [plugin/README.md](plugin/README.md)):

- Rebuild and restart AWM first: migrations `0028_task_prs` (task PR links) and `0029_subtask_effort` (measured subtask effort) run at startup.
- Update the plugin, then `/reload-plugins` or a new session: 0.31.0 registers new hook events (`SubagentStart`, `SubagentStop`, `PostToolUseFailure`, and `PreToolUse` on `Agent|Task`) from the [Claude Code hooks reference](https://code.claude.com/docs/en/hooks). The official docs give no version numbers; community trackers place `SubagentStart` / `SubagentStop` around Claude Code 2.0.43 and `PostToolUseFailure` by 2.1.50, and 2.1.63 renamed the subagent tool `Task` to `Agent` (the hooks match both). Use a recent Claude Code: how older versions treat unknown hook events is not documented.
- Repos wired with `awm init --hooks pretool` (or `--hooks all`): run `awm init <repo> --hooks pretool` (resp. `--hooks all`) again. A plain `awm init <repo>` only refreshes the hooks already installed, so it does not add the new `push-gate` and `test-result` entries.
- Every Bash / PowerShell call now runs more hook processes: `pretool-reminder` + `push-gate` before it and `posttool-links` + `test-result` after it (also after a failed command, `PostToolUseFailure`), each a short `node` start; most exit at once when the command is not a commit, push, PR or test run.

Rolling out a new protocol: rebuild and restart AWM, update the plugin (`/plugin` → awm → update, then `/reload-plugins`), and refresh repos set up with `awm init` (`awm init --check <repo>` shows whether a repo's block or hooks are outdated; `awm init <repo>` upgrades the block and refreshes installed hooks in place). Details and the bump rule: [docs/CONTRACT.md](docs/CONTRACT.md#protocol-versioning).

## MCP tools

Endpoint: `POST /mcp` (Streamable HTTP, stateless). All tools accept an optional `agentId` (except `register_agent`, `list_projects`) which also refreshes the agent's `last_seen` (it is the agent's heartbeat and un-marks a stale agent).

| Tool | Purpose | Key args |
|---|---|---|
| `register_agent` | Call once per session. Creates the project by name if needed, registers/refreshes the agent; returns `agentId`, `projectId`, `claimableTasks` (ready `todo`/`in_progress` tasks that are unassigned, yours, or held by a stale agent, i.e. `orphaned: true`; yours first, then by priority (p0 first), then board position; each item has `priority` and `labels`), `otherOpenCount` (open tasks held by live others, blocked, or waiting on dependencies), `unreadMessages` (your unread project messages), `liveAgents` (`[{id, name}]` of the other live agents), `recentHandoffs` (the 3 newest task handoffs of the project: title, status, author, `changed`, `remaining`, truncated to 300 chars), `projectNotes` (short form `{text, truncated, version}` of the project notes: the first ≤1,500 chars cut at a line break; `null` when there are none), `decisions` (short form `{text, truncated, count}` of the accepted decisions: one `ADR-<n> <title>: <decision>` line each, newest first; it shares the 1,500 chars with `projectNotes`; `null` when there are none), `templates` (names of the project's task templates, sorted; pass one as `create_task` `template`), `milestones` (names of the project's milestones, sorted; pass one as `list_tasks` / `create_task` `milestone`), `labels` (names of the project's labels, sorted case-insensitively; pass them as `create_task` / `update_task` `labels` or one as `list_tasks` `label`), `definitionOfDone` (`[{id, text}]`: the project's Definition of Done, `[]` when none; confirm verified items with `update_task` `dodConfirmed`), `reviewRequired` (the project's review gate: `true` = finish with `in_review`, never `done`), the server `protocolVersion` and, only on a protocol mismatch, `protocolNotice`. | `name`, `project`, `rootPath?`, `sessionLabel?`, `protocolVersion?` |
| `list_projects` | All projects with task counts per status (archived tasks excluded) and `archivedCount`. | none |
| `recall` | Search the board's memory for earlier work on a topic (decisions, handoffs, documents, notes, tasks, messages): hybrid semantic + keyword search, FTS-only fallback. Returns `{mode, hits[]}` with kind, task key / title / status, project, title, snippet, date, and the handoff `changed` / `remaining` or the decision text as `context`. | `query`, `projectId?`, `kinds?`, `limit?` (default 8, max 20) |
| `list_tasks` | Tasks of a project with subtask counts, `blockedBy` (ids of tasks it waits on), `isReady` (all of them done), `orphaned` (its agent was marked stale) and `openQuestions` (questions waiting for the human). Done tasks are hidden unless `status: "done"` or `includeDone: true`; archived tasks unless `includeArchived: true`; `deleted: true` lists only the trash (deleted tasks, newest first); `milestone` (a name, or `"none"`) keeps only the tasks of that milestone; `label` (a name, or `"none"`) only the tasks carrying that label; `priority` (`p0`..`p3`) only tasks of that priority. Items carry `priority` and `labels`. | `projectId`, `status?`, `priority?`, `includeArchived?`, `includeDone?`, `deleted?`, `milestone?`, `sprint?`, `label?`, `role?`, `due?`, `fields?`, `parentId?` |
| `get_task` | One task with subtasks, notes, `noteEntries` (the newest 20, `noteEntriesTotal`) and `documents` (metadata), `summary` (its latest handoff `{changed, files, remaining, agentName, createdAt}` or `null`), linked `files` and `commits` (each subtask carries its own), the last 20 activity entries, `blockedByTasks` (prerequisites), `blocks` (tasks waiting on it), `comments` (the newest 10 task comments, oldest first) with `commentsTotal`, `openQuestions` and `questions` (up to 10 newest, with answers; cancelled ones omitted), `dodCheck` (the Definition-of-Done check recorded when the task was done, or `null`) and `definitionOfDone` (the project's current items). | `taskId` |
| `create_task` | Create a task (assigned to you), optionally with a plan and prerequisites. `template` (a project template name, case-insensitive) appends that template's steps after `subtasks`; `milestone` (a project milestone name, case-insensitive) files the task under that milestone; `priority` (`p0` urgent, `p1` high, `p2` normal (default), `p3` low) sets its priority; `labels` (project label names, case-insensitive) tags it (a template's labels are added); an unknown name fails with the available names. | `projectId`, `title`, `description?`, `status?`, `priority?`, `subtasks?` (titles), `template?`, `milestone?`, `labels?`, `labelIds?` (UI use), `criteria?` (acceptance criteria texts), `blockedBy?` (task ids), `agentId?` |
| `create_tasks` | Create several tasks (up to 200) in one call and one transaction (all or nothing); use it instead of repeated `create_task` for 2+ tasks. Each item takes the `create_task` fields plus an optional `key`; `blockedBy` may name keys of other items of the batch (earlier or later) or existing task ids. Returns `{tasks: [{key?, id, title, status, position, blockedBy, isReady, subtaskIds}]}` in input order. | `projectId`, `tasks` (items: `key?`, `title`, `description?`, `status?`, `priority?`, `subtasks?`, `template?`, `milestone?`, `labels?`, `labelIds?`, `criteria?`, `blockedBy?`), `agentId?` |
| `claim_task` | Atomically take a task before working on it: assigns it to you and sets `in_progress`. Takes over orphaned tasks. Fails (`isError`) if another live agent holds it, if it is `done`, `blocked` or `in_review`, or if it is not ready (a `blockedBy` task is not `done`). Returns the task (with its previous `summary`, if any) plus `dependencyHandoffs` (handoffs of its `blockedBy` tasks) and, when you now hold more `in_progress` tasks than the project's WIP limit, `wipWarning` (a warning only, the claim is never blocked). | `taskId`, `agentId` (required) |
| `release_task` | Give your task back: unassign it, `in_progress` -> `todo`, optional handoff note. Returns `{ taskId, status }`. | `taskId`, `agentId` (required), `note?` |
| `update_task` | Update title, description, status, notes (replaces; the old text stays in the UI history), handoff `summary`, linked `files` / `commits` (replace; `[]` clears; use `add_links` to append), assignee, position. Finish with `status: "done"` + `summary {changed, files, remaining}` (the handoff the next agent reads, its `files` are also linked to the task; `null` clears it); setting `done` without any summary succeeds but the result carries a `hint`. With the project's review gate (`reviewRequired`), agents finish with `status: "in_review"` instead (`done` is an error for them) and a human approves or sends the task back; `in_review` is an error without the gate. `dodConfirmed` (ids of the project's Definition-of-Done items you verified) records the DoD check when the task becomes `done` and replaces the confirmed set on a done task; unconfirmed items never block but add a `dodWarning`; unknown ids, or `dodConfirmed` on a task that is not (becoming) done, are an error. Use `claim_task` to take a task: an agent cannot reassign a task that a live other agent holds, nor set a not-ready task to `in_progress`. `blockedBy` replaces the dependencies (`[]` clears; self, other-project and cyclic dependencies are rejected). Setting `done` cancels open questions. `archived: true` archives a done task (an error otherwise), `false` restores it; reopening an archived task unarchives it. `milestone` (a name; `null` removes) moves the task to a milestone. `priority` (`p0`..`p3`) sets the priority; `labels` (names) REPLACES the task's whole label set (`[]` clears; include the ones to keep). | `taskId`, `title?`, `description?`, `status?`, `notes?`, `assignedAgentId?`, `position?`, `blockedBy?`, `summary?`, `files?`, `commits?`, `dodConfirmed?`, `archived?`, `milestone?`, `priority?`, `labels?`, `labelIds?` |
| `add_subtasks` | Append subtasks to a task's plan. | `taskId`, `titles` |
| `update_subtask` | Update title, status, notes (replaces; the old text stays in the UI history), position, linked `files` / `commits` (replace). A status change on a `todo` task moves the task to `in_progress` (rejected for an agent while the task is not ready); links never change a status. | `subtaskId`, `title?`, `status?`, `notes?`, `position?`, `files?`, `commits?` |
| `add_note` | Add one note entry (author + time) to a task (or to a subtask); short progress notes only. | `taskId`, `text`, `subtaskId?` |
| `add_comment` | Add a comment (Markdown, max 20000 chars) to a task's discussion thread. `@name` mentions a user (they get a notification) or an agent (a direct message). Comments are for talking to people; `add_note` stays the progress log. Returns the comment plus `unresolvedMentions` (the `@names` that matched nobody). | `taskId`, `body` |
| `list_comments` | A task's comments, newest first, as `{comments, total}`; deleted ones are placeholders (`deletedAt` set, empty `body`). Page back with `beforeId`. | `taskId`, `limit?`, `beforeId?` |
| `edit_comment` | Replace the body of your own comment (editing another author's fails); new mentions are notified. Returns the comment. | `commentId`, `body` |
| `delete_comment` | Delete your own comment (it stays as a placeholder). Returns `{commentId, deleted: true}`. | `commentId` |
| `attach_document` | Attach long Markdown (spec, plan, report) to a task or subtask as a named document (<= 20000 chars inline; larger files with the plugin script `awm-doc.mjs`). The same name stores a new version; identical content returns `unchanged: true`. | `taskId`, `name` (`*.md`), `content`, `subtaskId?` |
| `list_documents` | Document metadata of a task (or one subtask). Returns `{ documents }`. | `taskId`, `subtaskId?` |
| `get_document` | One document with its content (current, or a kept older `version`; 20 previous versions are kept). Long content comes in chunks of up to 60000 chars: the result has `offset`, `totalChars`, `truncated`, `nextOffset`; call again with `offset: nextOffset` until it is `null` (or download via `GET /api/documents/:id?raw=1`). | `documentId`, `version?`, `offset?`, `maxChars?` |
| `add_links` | Link files you changed (repo-relative paths; absolute ones under the project's `rootPath` are made relative) and commits you made (7-40 char SHAs) to a task, or to one of its subtasks. Appends, de-duplicated (a short SHA and its full form count once). Max 100 files / 50 commits per call, 200 / 100 per task or subtask. Returns `{ taskId, subtaskId, files, commits, added }`. | `taskId`, `subtaskId?`, `files?`, `commits?`, `agentId?` |
| `get_project_notes` | Read the project's full notes (durable decisions and conventions). Returns `{ projectId, notes, version, updatedAt, updatedByName }` (`notes: null`, `version: 0` when never written). | `projectId`, `agentId?` |
| `get_board_review` | Read-only heuristic board review: stale in-progress tasks, thin todos, near-duplicate titles, orphaned tasks, old open questions, overdue milestones (see the `awm:board-review` agent). Returns `{ report, settings: { allowProposals } }`. | `projectId?` (default: the agent's project), `kinds?`, `agentId?` |
| `set_project_notes` | Save project notes for all future agents (not task progress). `mode: "append"` (preferred) adds a paragraph; `"replace"` (default) rewrites them (`""` clears); pass `baseVersion` from `get_project_notes` to fail instead of overwriting a concurrent change. Max 10,000 chars (an append past it fails: condense with `replace`); agents see the first 1,500 at registration. Returns `{ projectId, version, length, truncatedInRegister }`. | `projectId`, `text`, `mode?`, `baseVersion?`, `agentId?` |
| `propose_decision` | Propose a project-wide decision (ADR) for the human to accept or reject on the board; it gets the next number `ADR-<n>`. `supersedes` = the number of an accepted decision it replaces (superseded once this one is accepted). Returns `{ decisionId, number, status: "proposed" }`. | `projectId`, `title`, `decision`, `context?`, `consequences?`, `taskId?`, `supersedes?`, `agentId?` |
| `list_decisions` | The project's decision log by number, optionally one `status` (`proposed` / `accepted` / `rejected` / `superseded`). Returns `{ decisions: [{ number, title, status, context, decision, consequences, supersedes, supersededBy, taskId, agentName, createdAt, decidedAt }] }`. | `projectId`, `status?`, `agentId?` |
| `list_templates` | The project's task templates (named standard step lists), by name. Returns `{ templates: [{ name, description, subtasks, labels }] }`. | `projectId`, `agentId?` |
| `set_template` | Create or replace a template by name (case-insensitive; the stored name keeps its case): its steps and, unless omitted, its description (`null` clears) and labels (added to tasks created from it). Tasks created from it earlier are unchanged. Returns `{ name, subtasks, labels, created }`. | `projectId`, `name` (1-50 chars), `subtasks` (1-50 titles), `description?`, `labels?`, `agentId?` |
| `delete_template` | Delete a template by name; existing tasks are unchanged. Returns `{ deleted: name }`. | `projectId`, `name`, `agentId?` |
| `list_milestones` | The project's milestones (named groups of tasks: a release, a feature area), by name, each with its task counts by status. Returns `{ milestones: [{ name, description, dueDate, taskCounts }] }`. | `projectId`, `agentId?` |
| `set_milestone` | Create a milestone by name (case-insensitive; the stored name keeps its case), or update the description / due date of the existing one (omitted = keep, `null` = clear). Returns `{ name, description, dueDate, created }`. | `projectId`, `name` (1-80 chars), `description?`, `dueDate?` (`YYYY-MM-DD`), `agentId?` |
| `delete_milestone` | Delete a milestone by name; its tasks stay and are left without a milestone. Returns `{ deleted: name }`. | `projectId`, `name`, `agentId?` |
| `list_schedules` | The project's recurring-task schedules: each creates a task `<title> <YYYY-MM-DD>` on its cron schedule (template steps, milestone; blocked by the previous run while that is open). Returns `{ schedules: [{ name, cron, timezone, title, description, template, milestone, enabled, nextRunAt, lastRunAt, lastTaskId }] }`. | `projectId`, `agentId?` |
| `set_schedule` | Create a schedule by name (case-insensitive) or update the given fields of the existing one (omitted = keep, `null` clears description / template / milestone); a new one needs `cron` and `title`. Returns the schedule and `created`. | `projectId`, `name` (1-80 chars), `cron?` (5 fields or `@daily` / `@weekly` / ...), `timezone?` (IANA, default UTC), `title?`, `description?`, `template?`, `milestone?`, `enabled?`, `agentId?` |
| `delete_schedule` | Delete a schedule by name; the tasks it created stay. Returns `{ deleted: name }`. | `projectId`, `name`, `agentId?` |
| `list_labels` | The project's labels (named, coloured tags; a task can carry several), by name, each with the number of tasks carrying it. Returns `{ labels: [{ name, color, taskCount }] }`. | `projectId`, `agentId?` |
| `set_label` | Create a label by name (case-insensitive; the stored name keeps its case), or change the colour of the existing one (omitted = keep; a new label gets the first unused palette colour). Only when the user asks for one. Returns `{ name, color, created }`. | `projectId`, `name` (1-40 chars), `color?` (`gray`, `red`, `orange`, `amber`, `yellow`, `lime`, `green`, `teal`, `cyan`, `blue`, `violet`, `pink`), `agentId?` |
| `delete_label` | Delete a label by name; its tasks stay and lose the label. Returns `{ deleted: name }`. | `projectId`, `name`, `agentId?` |
| `ask_human` | Ask the human watching the board a question about a task (shown in the UI with an answer box and optional one-click options). Does not change the task status. Fails if the task is `done` or already has 5 open questions. Returns `{ questionId, taskId, status: "open" }`. | `taskId`, `question`, `subtaskId?`, `options?` (up to 6 short choices), `toUser?` (a user name: ask one person), `kind?` (`decision` \| `approval` \| `info` \| `blocker`; shown as a chip), `agentId?` |
| `wait_for_answer` | Waits up to `timeoutSec` (default 45, max 50; larger values are clamped; 0 = just check) for an answer. Returns `{ questionId, taskId, status, answer, timedOut }`: `open` with `timedOut: true`, `answered` with the answer, or `cancelled`. Call again to keep waiting. | `questionId`, `timeoutSec?`, `agentId?` |
| `cancel_question` | Withdraw an open question you no longer need answered. | `questionId`, `agentId?` |
| `post_message` | Post a short message to every agent of the project and the UI (omit `toAgentId`) or to one agent. For coordination: what you are changing, what you finished, what you need. Returns `{ id, createdAt }`. | `projectId`, `text` (max 2000), `toAgentId?`, `agentId` (required: the sender) |
| `read_messages` | Your unread messages (broadcasts and ones sent to you; `fromName: null` = the human), oldest first, marked read; the newest `limit` (default 20, max 100) per page, older ones counted in `skipped` and reachable with `cursor` (the previous `nextCursor`); the inbox is marked read when the walk reaches the oldest unread message, or at once with `markRead: "page"` (keeps `nextCursor`) / `"all"` (no `nextCursor`). `since` (ISO) re-reads history without marking. Returns `{ messages, skipped, nextCursor }`. | `agentId` (required), `since?`, `limit?`, `cursor?`, `markRead?` |
| `mark_messages_read` | Marks your unread messages read without returning them: up to `upTo` (a message id) or everything visible now; never moves backwards. Returns `{ marked, unread }`. | `agentId` (required), `upTo?` |
| `sync_subtasks` | Mirror a todo list onto the task's subtasks (match by title, create missing, optionally prune: `prune: true` moves subtasks that are not in `items` to the trash). Status changes follow the normal rules (a `todo` task moves to `in_progress`). | `taskId`, `items` (`[{title, status}]`), `prune?` |
| `add_criteria` | Append acceptance criteria to a task: short, observable conditions that must hold for it to be done (unticked). Returns `{criteria}` (`{id, text, done}`). | `taskId`, `texts`, `agentId?` |
| `update_criterion` | Tick (`done: true`) or untick an acceptance criterion, or edit its `text`. Tick only criteria you verified. `update_task` done / in_review adds `criteriaWarning` while some are unticked. | `criterionId`, `done?`, `text?`, `agentId?` |
| `remove_criterion` | Remove an acceptance criterion. Returns `{removed}`. | `criterionId`, `agentId?` |
| `restore_task` | Bring a deleted task (or, with `subtaskId`, one deleted subtask of a live task) back from the trash, unchanged. Fails (`isError`) when it is not deleted, was purged, or the subtask's task is deleted. Returns the task (as `get_task`). | `taskId`, `subtaskId?`, `agentId?` |
| `link_tasks` | Record a non-blocking relation between tasks of one project: `kind` `relates` (symmetric, any number of targets) or `duplicates` (`taskId` duplicates the single target, the original; `close: true` also sets `taskId` to `done`, subject to the review gate). Both tasks show it (`get_task` `relations`). Not for ordering (`blockedBy`) or files/commits (`add_links`). A pair already related with another kind fails: `unlink_tasks` first. Returns `{ taskId, relations, added, removed, closed }`. | `taskId`, `kind`, `targets`, `close?`, `agentId?` |
| `unlink_tasks` | Remove the relation (any kind, either direction) between `taskId` and each target; targets without one are ignored. Returns the same shape as `link_tasks`. | `taskId`, `targets`, `agentId?` |
| `clone_task` | Copy a task as a new `todo` task at the end of the board: description, priority, estimate, labels, milestone, dependencies and the subtasks (all `todo`). Not copied: status, assignee, notes, documents, links, questions, handoff. Default title `Copy: <title>`; does not claim the copy. Returns the new task (as `get_task`). | `taskId`, `title?`, `milestone?`, `agentId?` |
| `vote_decision` | Vote `for` / `against` on a proposed decision (`none` withdraws your vote); one vote per agent while it is proposed. Votes advise the human, who still decides. Returns `{ number, status, votes: { for, against, mine } }`. | `projectId`, `number`, `vote`, `agentId?` |
| `list_sprints` | The project's sprints (planned / active / completed) with progress, `daysLeft` of the active one and the velocity of completed sprints. Pass a sprint name as `list_tasks` / `create_task` / `update_task` `sprint`. Returns `{ sprints, velocity }`. | `projectId`, `agentId?` |
| `set_sprint` | Create a sprint by name, or update the goal / dates / capacity of the existing planned or active one; `start: true` starts it (one active sprint per project). Only when the user asks. Returns `{ name, state, goal, startDate, endDate, capacityHours, created }`. | `projectId`, `name`, `goal?`, `startDate?`, `endDate?`, `start?`, `capacityHours?`, `agentId?` |
| `complete_sprint` | Complete a sprint (default: the active one); `openTasks` decides about its open tasks: `backlog`, `keep` or `move` (to the planned sprint `toSprint`). Only when the user asks. Returns `{ name, stats, moved, toSprint }`. | `projectId`, `openTasks`, `name?`, `toSprint?`, `agentId?` |
| `run_schedule` | Run a recurring-task schedule now: creates its task at once, titled with today's date (the next scheduled run is unchanged). Only when the user asks. Returns `{ name, taskId, title, lastRunAt, nextRunAt }`. | `projectId`, `name`, `agentId?` |
| `list_fields` | The project's custom fields (typed task values): name, type, `required`, `onCard`, `inList`, `filterable`, options. Set values with `create_task` / `update_task` `fields` or `set_field`. Returns `{ fields }`. | `projectId`, `agentId?` |
| `define_field` | Create a custom field by name (type `text`, `number`, `boolean`, `date`, `choice`, `multi_choice`; options for the choice types) or change the flags of the existing one (the type cannot change; options are only added). Only when the user asks. Returns `{ name, type, options, created }`. | `projectId`, `name`, `type?`, `options?`, `required?`, `onCard?`, `inList?`, `filterable?`, `archived?`, `agentId?` |
| `set_field` | Set one custom field value on a task by field name (`null` clears it); same as `update_task` `fields`. Returns the task. | `taskId`, `name`, `value`, `agentId?` |

Domain errors (not found, conflicts such as a task held by another agent, invalid input) are returned as tool results with `isError: true`, not as protocol errors.

### MCP resources

The same endpoint also serves two read-only resources (`application/json`), so a resource-aware client can read board state without a tool call. In Claude Code, type `@` to attach a project's task list or an open task to your prompt; the model can also read them with its built-in resource tool. All changes still go through the tools.

| Resource | Content |
|---|---|
| `awm://project/{projectId}/tasks` | `{ tasks }`: the same JSON as `list_tasks` without filters (archived tasks excluded). |
| `awm://task/{taskId}` | One task: the same JSON as `get_task` (subtasks, notes, summary, links, `externalRef`, last 20 activity entries, questions, `definitionOfDone`); done and archived tasks too. |

`resources/list` offers one entry per project plus the open (`todo` / `in_progress` / `blocked`) tasks of all projects, newest 100 by last update; any other task is still readable by its URI. The list is a snapshot: open Claude Code sessions see new tasks after `/mcp` -> reconnect (or a new session). Reading a resource writes no activity and is not a heartbeat (it carries no `agentId`). There are no subscriptions or change notifications (the endpoint is stateless): re-read when needed. An unknown id answers JSON-RPC error `-32002` (resource not found). Webhook configuration and GitHub data are not exposed. See [docs/CONTRACT.md](docs/CONTRACT.md#mcp-resources).

## REST & WebSocket API

The web UI uses a JSON REST API under `/api` and a WebSocket at `/api/ws` for live updates (a JSON message per change, carrying `project.changed | task.changed | subtask.changed | activity.added | agent.changed | question.changed | message.changed | ...`; the full list is `ServerEventSchema` in `@awm/shared`). Endpoints, payloads, error format, notes semantics and activity payloads are specified in [docs/CONTRACT.md](docs/CONTRACT.md). Shared types and zod schemas live in `packages/shared`.

The project's Board and List tabs can be filtered by status, text (task and subtask titles, descriptions and notes, note entries and documents), agent (or unassigned), milestone (or no milestone), last-updated date range, and the orphaned / needs-input toggles; "Show archived" also lists archived tasks. Filters live in the page URL, so a filtered view survives reloads and can be shared; the server side is `GET /api/projects/:id/tasks?status=&q=&agent=&milestone=&updatedFrom=&updatedTo=&includeArchived=` (see [docs/CONTRACT.md](docs/CONTRACT.md#task-list-filters)). MCP `list_tasks` takes its own filters (`status`, `priority`, `milestone`, `sprint`, `label`, `role`, `due`, `fields`, `parentId`, `includeArchived`, `includeDone`, `deleted`; names, not ids).

The **Overview** page (`/overview`, sidebar) shows all projects at once: stat tiles (needs input, blocked, in progress, live agents), the agents (live, plus idle or stale ones holding open work, each with its current task) and the tasks that need input, are blocked or are in progress, each a link to its task page (open questions link to the Inbox); archived tasks are left out. It is backed by `GET /api/overview` (read-only, see [docs/CONTRACT.md](docs/CONTRACT.md#global-overview)).

The project's **Metrics** tab (`/projects/:id/metrics`) answers "how long did this sit in blocked", "how long did that agent work" and "who finished what" for the last 7 d / 30 d / all (up to 366 days; `?range=`): tasks and subtasks completed, median / average cycle time (first in progress -> done), per-agent sessions (a session ends after 30 minutes without activity, on re-registration or when the agent goes stale), and a time-in-status bar per task (expand a row for its subtasks). Everything is derived from the activity log on read; nothing is stored. It is backed by `GET /api/projects/:id/metrics?from=&to=&includeSubtasks=&includeArchived=` (see [docs/CONTRACT.md](docs/CONTRACT.md#metrics)).

The project's **Timeline** tab (`/projects/:id/timeline`) is a Gantt-style view of who worked when: one lane per agent (plus a muted "You (UI)" lane), one bar per session (same 30-minute gap rule), a now line, live bars that keep growing, and diamonds where a task went done / blocked or a question was asked. Hover, focus or tap a bar to see the tasks it touched; pick Today / 3 d / 7 d / 30 d. Bars reflect writes only (read-only calls are not logged). It is backed by `GET /api/projects/:id/timeline?from=&to=&gapMin=` (see [docs/CONTRACT.md](docs/CONTRACT.md#session-timeline)). Below the chart, the **Time travel** slider opens the board as it was at a chosen moment (`/projects/:id?at=<time>`, read only) with an option to restore it (see "Backup & restore").

**Export and import tasks** in the project's Settings tab (Data): download every task as JSON (restorable) or CSV (scope all / open / done, archived and documents optional), and import tasks from an AWM JSON export, a Trello board JSON or a CSV (Jira, Asana, Trello or any spreadsheet) with column mapping and a dry-run preview before anything is written (`GET /api/projects/:id/export/tasks`, `POST /api/projects/:id/import`; see [docs/CONTRACT.md](docs/CONTRACT.md)).

**Migrate a project from another AWM** (another computer's board) in one call: the target server pulls the export itself and imports it. In the web UI: Settings > Data > "Import from another AWM" (board URL, its token, the remote project; Preview, then Import; "Keep original dates" and "Assign by agent name" are the two options below, also in the Import tasks dialog). From the CLI, on the target machine, in the destination project's directory:

```bash
awm task migrate http://192.168.1.20:4000 "My Project" --preserve-timestamps --map-assignees --dry-run   # preview
awm task migrate http://192.168.1.20:4000 "My Project" --preserve-timestamps --map-assignees             # import
```

`--remote-token` (or `AWM_REMOTE_TOKEN`) is the other board's token when it has one. `--preserve-timestamps` keeps the original creation and completion times (Metrics and the changelog stay true); `--map-assignees` assigns open tasks to agents of the destination project that have the same name as on the source. Same thing over REST: `POST /api/projects/:id/import/remote {url, token?, project, dryRun, options: {preserveTimestamps, mapAssignees}}` (both options also work on `POST /api/projects/:id/import` and `awm task import`). The remote may be any LAN or loopback address; see [docs/CONTRACT.md](docs/CONTRACT.md#remote-import) for the rules and what is not carried over (agents, questions, settings, activity beyond creation / completion).

**Export changelog** in the project's Settings tab turns done tasks (archived ones included) into a Markdown changelog / release notes: pick an optional date range (UTC days) and whether to list done subtasks, check the preview, then Copy or Download `.md`. Each entry is the task title, the completing agent, and its handoff summary (`changed`), else its last note. The same output comes from `awm export` and `GET /api/projects/:id/export?format=json|md&since=&until=&includeSubtasks=&includeArchived=` (see [docs/CONTRACT.md](docs/CONTRACT.md#changelog-export)).

The **Webhooks** section of the project's Settings tab (`/projects/:id/settings#webhooks`; the old `/projects/:id/webhooks` redirects there) sends selected activity to Slack, Discord, ntfy or any HTTP(S) endpoint, so you hear about it away from the browser: e.g. a Slack / Discord / ntfy preset posts when a task goes `done` or `blocked` and when an agent asks you a question. Pick any activity type (optionally only status changes to given statuses), an optional signing secret (`X-AWM-Signature: sha256=HMAC(secret, "<timestamp>.<body>")`) and up to 5 custom headers (e.g. ntfy `Authorization`). Deliveries are queued in the same transaction as the change, sent in the background by `awm serve` (retried 6 times over ~43 minutes, `Retry-After` honoured; 10 failed deliveries in a row disable the webhook), and listed per webhook with status, HTTP code and payload, with Retry and "Send test". The URL, secret and header values are write-only (shown masked). There are no MCP tools for webhooks: agents cannot add or change them. See [docs/CONTRACT.md](docs/CONTRACT.md#webhooks).

**Import from GitHub** (project Settings > GitHub) turns GitHub issues into tasks: set the repository (`owner/repo`; a github.com `repoUrl` is used when none is set), filter by state and labels, tick issues and import them (open -> To do, closed -> Done, unassigned, the issue body as description). Imported issues are remembered per project (`externalRef` `github:owner/repo#123`, shown as a `#123` chip and an `owner/repo#123` link on the task page), so importing again skips them. On the task page, **Create GitHub issue** exports a task as a new issue (title, description, subtasks as a checklist, a footer with the `[awm:<taskId>]` marker and the linked commit SHAs) and links it; **Unlink** removes the link. There is no ongoing sync: later edits on either side are not copied. Token: `AWM_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`, else the GitHub CLI's login (`gh auth login`); a fine-grained token needs "Issues: read & write" on the repository (classic: `repo` / `public_repo`). The token stays in server memory only. Agents only see the read-only `externalRef` (no MCP tools). See [docs/CONTRACT.md](docs/CONTRACT.md#github-integration).

## Data model

```
project 1 --- * task 1 --- * subtask
   |             |
   +-- notes (1:1: durable decisions/conventions, versioned)
   +-- * task template (name unique per project, case-insensitive; ordered step titles)
   +-- * milestone (name unique per project, case-insensitive; description, due date) 1 --- * task (optional membership)
   +-- definition of done (ordered checklist, JSON column; each done task keeps a dod_check snapshot)
   |             +-- assigned agent (optional)
   |             +-- * blocked by (task_dependencies: prerequisite tasks, same project)
   |             +-- * related to / duplicate of (task_relations: non-blocking, same project)
   |             +-- * question (to the human: open -> answered | cancelled)
   |             +-- summary (latest handoff: changed, files, remaining; JSON column)
   |             +-- files, commits (linked paths and SHAs; JSON columns, also on each subtask)
   |             +-- * note version (previous notes text, per task and per subtask; newest 20 kept)
   |             +-- * note entry (one per add_note / release note; task-level or per subtask)
   |             +-- * document (named .md, per task or subtask; 20 previous versions kept)
   +-- * agent (name, session label, registered_at, last_seen_at, stale_at; read cursor for messages)
   +-- * message (from agent or the human, to everyone or one agent; retention 1000 / 14 days)
   +-- * activity (append-only log: who changed what, with JSON payload)
   +-- * webhook (URL, format, events, secret, headers) 1 --- * webhook delivery (outbox + log, 7 days / newest 200)
```

- **Project**: identified by name (the repo folder name); `rootPath` is informational (also used to make linked paths relative); optional `repoUrl` (http/https, set in the project's Settings tab) turns linked files and commits into repository links; optional `githubRepo` (`owner/repo`) is the repository for GitHub issue import / export (a github.com `repoUrl` is used when it is unset). A task linked to a GitHub issue has `externalRef` (`github:owner/repo#123`, unique per project).
- **Project notes**: one free-text document per project (max 10,000 chars, versioned) with durable decisions and conventions, edited on the project's Notes tab or by agents with `set_project_notes` (`append` / `replace`, optional `baseVersion` for conflict detection). Agents get the first 1,500 chars at `register_agent` (`projectNotes`) and in the plugin's session-start context. Edits are logged as `project.notes_updated`. See [docs/CONTRACT.md](docs/CONTRACT.md#project-notes).
- **Decision log**: numbered decisions (`ADR-1`, `ADR-2`, ...) with context, decision and consequences, next to the notes on the Notes tab. Agents propose them with `propose_decision`; you accept or reject them, record your own and supersede accepted ones by a newer decision. Accepted decisions reach every agent at `register_agent` (`decisions`, sharing the 1,500 chars with the notes); a task page lists the decisions that came from it. See [docs/CONTRACT.md](docs/CONTRACT.md#decision-log).
- **Task template**: a named, per-project list of step titles (e.g. `feature` -> implement, tests, docs, typecheck), managed in the project's Settings tab ("Task templates") or by agents with `set_template` / `delete_template`. Creating a task with `template` (the "Template" select in "New task", or `create_task` `template`) copies its steps after the task's own subtasks; the task keeps no link to the template, so later edits never change it (`task.created` records the name). `register_agent` lists the names and the plugin shows them at session start. Changes are logged as `template.created` / `template.updated` / `template.deleted`. See [docs/CONTRACT.md](docs/CONTRACT.md#task-templates).
- **Milestone**: a named, per-project group of tasks (e.g. `v1.0`, `Onboarding`) with an optional description and due date, managed in the project's Milestones tab (`/projects/:id/milestones`, between Graph and Sprints; progress per milestone and "Show tasks") or by agents with `set_milestone` / `delete_milestone`. A task belongs to at most one milestone: the "Milestone" select in "New task" and on the task page, or `create_task` / `update_task` `milestone` (by name); the task list filters by milestone (`?milestone=`, `list_tasks` `milestone`). Deleting a milestone leaves its tasks without one. `register_agent` lists the names. Changes are logged as `milestone.created` / `milestone.updated` / `milestone.deleted`. See [docs/CONTRACT.md](docs/CONTRACT.md#milestones).
- **Label**: a named, coloured per-project tag (max 50 per project, 12-colour palette), managed in the project's Settings tab ("Labels") or by agents with `set_label` / `delete_label`. A task carries up to 10: the "Labels" picker in "New task" and on the task page, or `create_task` / `update_task` `labels` (by name; `update_task` replaces the set); a template can add labels to the tasks created from it. Cards and rows show them as chips; the task list filters by label (`?label=<id>,<id>` = any of them, `?label=none`, `list_tasks` `label`). `register_agent` lists the names. Changes are logged as `label.created` / `label.updated` / `label.deleted`. See [docs/CONTRACT.md](docs/CONTRACT.md#labels).
- **Archiving**: done tasks untouched for 14 days (`--archive-after-days` / `AWM_ARCHIVE_AFTER_DAYS`, `0` = off) are archived by the server: flagged with `archivedAt`, not deleted, and hidden from task lists, `list_tasks`, `register_agent` and the project counts (the project card shows "N archived"). "Archive done" (the Board's Done column header, the List's footer) archives every done task now; the task page has Archive / Unarchive, and "Show archived" lists them. Only done tasks can be archived; reopening one unarchives it. See [docs/CONTRACT.md](docs/CONTRACT.md#archiving).
- **Recurring task**: a named per-project cron schedule (5-field cron in an IANA time zone) managed in the project's Settings tab ("Recurring tasks", with the next 3 runs and "Run now") or by agents with `set_schedule` / `delete_schedule`. `awm serve` checks every 60 s and creates a task `<title> <YYYY-MM-DD>` per run with the schedule's description, template steps and milestone; while the previous run's task is open the new one is blocked by it. See [docs/CONTRACT.md](docs/CONTRACT.md#recurring-tasks).
- **Project digest**: a report of what was closed and opened, what is blocked, open questions, tasks waiting for review, orphaned tasks and per-agent activity (`GET /api/projects/:id/digest`, or "Get digest" in Settings -> Project digest). Give the project a cron schedule and a webhook and `awm serve` sends it as a `project.digest` message (Slack, Discord, ntfy or JSON) through the webhook outbox. See [docs/CONTRACT.md](docs/CONTRACT.md#project-digest).
- **Board review**: deterministic heuristics over a project's board: stale in-progress tasks, thin todos (no description or too few steps), near-duplicate titles, orphaned tasks, old open questions and overdue milestones (`GET /api/projects/:id/review`, MCP `get_board_review`, Settings -> Board review with thresholds and its own cron schedule, which stores the result and posts one board message when there are findings; the Overview shows the last run per project). The plugin's `awm:board-review` agent (haiku) reads it, comments on the flagged tasks and may propose `proposal:` tasks; start it on request, from a Claude Code routine or with `/loop`. See [docs/CONTRACT.md](docs/CONTRACT.md#board-review).
- **Definition of done**: an ordered per-project checklist (max 20 items of up to 200 chars, unique case-insensitively), edited only in the project's Settings tab ("Definition of done", `PATCH /api/projects/:id` `definitionOfDone`; unchanged texts keep their item ids). When a task becomes `done` it stores a snapshot (`dodCheck`) with the items the agent confirmed via `update_task` `dodConfirmed`; done is never blocked, but unconfirmed items show as an amber `DoD c/t` chip and can be ticked later on the task page. Reopening a task clears its check. `register_agent` / `get_task` return the list and the plugin shows it at session start. See [docs/CONTRACT.md](docs/CONTRACT.md#definition-of-done).
- **Links**: `files` and `commits` on a task and on each subtask: what an agent touched and committed (`add_links` appends, `update_task` / `update_subtask` replace). Paths are normalised (`/` separators, relative to `rootPath` when under it), SHAs lowercased; a handoff's `files` are merged into the task's files. The task page shows them as chips ("Files & commits"; repo blob/commit links with a `repoUrl`, `vscode://` links via `rootPath` otherwise); task lists never carry them. See [docs/CONTRACT.md](docs/CONTRACT.md#links).
- **Task**: title, description, status, notes, position, optional assigned agent, optional prerequisites (`blockedBy`, up to 20 tasks of the same project, no cycles). `isReady` is true when every prerequisite is `done`; agents cannot start a task that is not ready, the UI can (see [docs/CONTRACT.md](docs/CONTRACT.md#dependencies)). In the UI the task page shows the title and description read-only; the **Edit** button at the top opens a form (Save, Cancel / Esc) for both, notes have their own Edit button, a subtask's title and notes are edited in place, and you delete with a confirmation, and reorder tasks (unfiltered list) and subtasks by drag & drop (mouse, touch or keyboard; `POST /api/tasks/:id/move` / `POST /api/subtasks/:id/move`, see [docs/CONTRACT.md](docs/CONTRACT.md#reordering)). The project's Board tab (`/projects/:id`) shows a Kanban board with To do / In progress / Blocked / Done columns (plus In review with the review gate): drag a card to another column to change its status (or within one to reorder; Alt+Arrow keys on a focused card do the same), with the same move endpoint; it honours the search / agent / date filters (moving is off while any is set), and archived tasks appear in Done only with Show archived.
- **Task relations**: non-blocking links between two tasks of one project, shown on both tasks and recorded in both histories (`task.relations_changed`; webhooks get one delivery per change): **relates to** (symmetric) and **duplicate of / duplicated by** (from the duplicate to its original; a task has at most one original, no cycles). Marking a duplicate can close it in the same call (`close: true` sets it to `done`, subject to the review gate). One relation per pair of tasks; at most 50 per task. Unlike `blockedBy`, relations never affect readiness or ordering; a clone copies none. REST `POST /api/tasks/:id/relations`, `DELETE /api/tasks/:id/relations/:otherId`, `GET /api/projects/:id/relations`; MCP `link_tasks` / `unlink_tasks`. See [docs/CONTRACT.md](docs/CONTRACT.md#task-relations).
- **Handoff summary**: the latest structured handoff of a task (`changed`, `files`, `remaining`, author, time), written with `update_task` `summary` (normally together with `status: "done"`). Shown on the task page ("Handoff"; a done task without one gets a `no handoff` badge); earlier handoffs stay in the activity log (`task.handoff`). The next agents get it via `get_task`, `register_agent` `recentHandoffs`, `claim_task` `dependencyHandoffs` and the plugin's session-start follow-ups. See [docs/CONTRACT.md](docs/CONTRACT.md#handoff-summary).
- **Subtask**: title, status, notes, position, linked files/commits (shown under "Details" in its row).
- **Trash (soft delete)**: deleting a task or subtask in the UI (or `sync_subtasks` `prune`) moves it to the trash: it gets `deletedAt` and disappears from every list, count and agent result (agents get `Task not found: <id> (deleted; restore_task to undo)`), but nothing is lost. The List / Board filters show a **Trash n** toggle (also "Open trash" in Settings); there, or on the trashed task's own page (read-only, with an amber banner), **Restore** brings it back exactly as it was (a subtask deleted on its own before its task stays in the trash). Agents can restore with `restore_task` and list the trash with `list_tasks {deleted: true}`, but cannot delete tasks. `awm purge` empties the trash for good (see "CLI reference"); until then deleted rows stay in the database and in backups.

- **Notes history**: when task or subtask notes are replaced or cleared (`update_task` / `update_subtask` `notes`, the UI editor), the previous text is kept as a version (the newest 20 per task and per subtask; `add_note` appends are not versioned, since they never remove text). The "History" button under the task notes (and in a subtask's "Details") lists them newest first with who replaced them, to copy or restore (a restore keeps the current text as a new version). Agents never see the history (`GET /api/tasks/:id/note-versions`, REST only). See [docs/CONTRACT.md](docs/CONTRACT.md#notes-history).
- **Note entries and documents**: every `add_note` (and `release_task` note) is its own entry with author and time, listed read-only under the task notes (`notes` itself is the replaceable scratchpad). Long Markdown (specs, plans, reports) is attached as a versioned document (`attach_document`, `POST /api/tasks/:id/documents`, or the plugin script `awm-doc.mjs`); the task page shows how many documents a task has. See [docs/CONTRACT.md](docs/CONTRACT.md#documents).
- **Markdown**: task and subtask notes, task descriptions and project notes / descriptions are stored verbatim and rendered as safe Markdown in the UI (GFM, single newlines kept; no raw HTML or images, links only to http/https/mailto); a Rendered / Raw toggle (remembered in this browser) shows the exact text. Clicking into an editor always shows the raw text.
- **Desktop notifications**: the bell in the sidebar footer turns on browser notifications for agent activity while an AWM tab is open: a question for you (needs input), a task or subtask set to `blocked`, a task `done`, a new agent; optionally orphaned tasks and stale agents. Per-kind toggles, "only when this tab is in the background" (default on) and a short sound are remembered in this browser; changes you make in the UI never notify. Needs `localhost` or HTTPS (a plain-HTTP LAN address cannot show notifications). With **Web Push** turned on in the same dialog, they also arrive while no AWM tab is open (see "HTTPS, Web Push and offline mode"). See [docs/CONTRACT.md](docs/CONTRACT.md#web-push).
- **Watching and notification settings**: signed-in users get a Watch / Watching button on every task (creating a task, answering a question or being asked one watches it automatically). At `/settings/notifications` they choose, per event, whether it covers the tasks they watch or all tasks and which channels deliver it (in-app feed in the Inbox, Web Push, personal webhook, email when the server has SMTP configured, see "Email"); a project's Settings has a Notifications section to override that or mute the project. Without a signed-in user, only the browser settings of the bell apply. See [docs/CONTRACT.md](docs/CONTRACT.md#watchers-and-notifications).
- **Question**: an agent's question to the human about a task (`ask_human`), optionally about one subtask and with up to 6 suggested answers; `open` until answered in the UI (`answered`), withdrawn, or closed because the task became `done` (`cancelled`). A task with `openQuestions > 0` shows **needs input** (its status is unchanged); the Inbox (`/inbox`) lists every open question with an answer box, the Board shows a one-line banner and the task page the question card. See [docs/CONTRACT.md](docs/CONTRACT.md#questions).
- **Message**: a short project-wide (`toAgentId` null) or direct note from an agent (`post_message`) or the human (the project's Notes tab, "Messages"). Agents read their unread ones with `read_messages` (per-agent read cursor; an agent never sees its own messages or direct messages between other agents); `register_agent` reports `unreadMessages`, and the plugin nudges at session start and on Stop. Each post also shows in the activity timeline (`message.posted`). Each project keeps the newest 1000 messages, none older than 14 days (pruned on post). See [docs/CONTRACT.md](docs/CONTRACT.md#messages).
- **Agent**: created by `register_agent`; `last_seen_at` is refreshed on every tool call that passes `agentId` (and by `POST /api/agents/:id/heartbeat`, which the plugin sends at every turn end). An agent shows as live for 2 minutes after that and counts as **stale** after 15 minutes (`AGENT_STALE_AFTER_MS`, configurable with `--stale-after`): other agents may claim the tasks a stale agent holds (see [docs/CONTRACT.md](docs/CONTRACT.md#claiming)). A sweep every 60 s sets `staleAt` on such agents and logs `agent.stale` + `task.orphaned`; their open tasks show as **orphaned** (status and assignee unchanged) until the agent's next call clears the mark (`agent.resumed`) or someone claims or unassigns the task (see [docs/CONTRACT.md](docs/CONTRACT.md#agent-staleness)). With a project's **agent cleanup** turned on (`agentCleanup`, on by default for new projects: 10 idle minutes, and on task done), agents idle for `idleMinutes` or whose last open task became `done` are hidden from the agent lists (`removedAt`, `agent.removed`) until they hold an open task again or re-register (`agent.restored`; see [docs/CONTRACT.md](docs/CONTRACT.md#agent-cleanup)).
- **Activity**: every change is logged with the acting agent (`agentId` is `null` for changes made from the UI). Webhook deliveries are the one exception: their state changes are kept in the webhook's delivery log, not in activity.
- **Statuses**: `todo`, `in_progress`, `blocked`, `done`, and `in_review` (only with the project's review gate). Marking a task `done` with open subtasks is allowed (the UI shows a warning); completing all subtasks does not auto-complete the task.

## Backup & restore

All state is one SQLite file (`~/.awm/awm.db`, or `--db` / `AWM_DB_PATH`) in WAL mode. Do not copy `awm.db` by hand while the server runs: recent writes live in `awm.db-wal`, so a plain copy misses them or catches a torn state. Use the CLI instead:

```bash
pnpm awm backup                         # -> ~/.awm/backups/awm-20261008-143000.db.gz (the server may keep running)
pnpm awm backup --out D:/backups/awm.db --force   # an --out ending in .db writes a raw database
# restore: stop `awm serve` first, then
pnpm awm import ~/.awm/backups/awm-20261008-143000.db.gz   # .db or .db.gz; asks [y/N]; --yes in scripts
```

- Backups are gzip-compressed by default (`.db.gz`). Text tables shrink 3-4x, but the semantic-search vectors (`search_vec`, float32, about half of a board database with embeddings on) barely compress, so such a database shrinks only ~1.7x (100 MB -> 60 MB measured in AWM-533; zstd or brotli would save only 6-12% more). The vectors stay in the backup on purpose: dropping them would mean a full re-embed after every import (hours on a CPU). `AWM_BACKUP_COMPRESS=off` makes the default names, the scheduled backups and the safety copies raw `.db` again, for tools that expect a plain database; an explicit `--out` decides by its own name (`.gz` = compressed). To open a `.db.gz` without `awm import`, unpack it first: `gunzip -c awm-20261008-143000.db.gz > awm-restored.db` (keeps the `.gz`; on Windows `tar -xf` does not read plain gzip, use 7-Zip or `wsl gunzip -c ...`). A manual restore is then: stop the server, move `awm.db` / `awm.db-wal` / `awm.db-shm` aside, put the unpacked file in place as `awm.db`, start the server (it migrates an older file on start); `awm import` does the same with validation and a safety copy.
- A backup is a single-file SQLite database (unpacked, open it with `sqlite3` or any SQLite browser). It contains everything on the board (tasks, notes, messages, activity, webhook URLs and secrets) **unencrypted**, so keep backups where only you can read them. The API token is not in the database (it lives in `~/.awm/token`), so a backup never contains it and a restore keeps the current token.
- `awm import` is a full replace: tasks deleted since the backup come back, everything newer is gone. The safety copy `awm-pre-import-<timestamp>.db.gz` in the backup directory holds the replaced database, so an import can be undone with another import. Backups from an older AWM are migrated during the import; ones from a newer AWM are refused (upgrade first). Restart `awm serve` afterwards: the UI shows the restored board after the restart, and agents (whose ids may not exist in the restored database) call `register_agent` again; the plugin's hooks fail soft until then.
- **Time travel (one project, without a backup file).** The Timeline tab has a *Time travel* slider: pick a moment and open the board as it was then, rebuilt from the activity log (read only, with cards marked *changed* / *removed since* and a list of tasks *added since*). **Restore this moment** writes that state back to the project's tasks and subtasks: it asks for confirmation with the number of changes, first saves a copy of the whole database as `awm-pre-restore-<timestamp>.db` in the backup directory, then applies everything in one transaction (tasks and subtasks created since go to the trash, nothing is hard-deleted). Milestones, note entries, documents, questions, templates and webhooks are not touched. The restore is logged like any other change, so it can itself be undone by restoring to a moment just before it, or completely with `awm import` of the pre-restore copy. Limits: only history written by this version on carries the earlier values of edited fields (older edits show as *unknown* and are left as they are), notes come back only while their note version is kept (the last 20 per task / subtask), and purged tasks are gone. Details: [docs/CONTRACT.md](docs/CONTRACT.md#time-travel).
- **Scheduled backups.** `awm serve` backs up the database every day at 03:00 by default. Only the instance that holds the leader lease runs the backup, so a blue/green board backs up once. Settings are environment variables:
  - `AWM_BACKUP_CRON`: a 5-field cron expression or macro (default `0 3 * * *`). `off` disables scheduled backups.
  - `AWM_BACKUP_TZ`: the time zone the cron is read in (default the time zone of the process, i.e. `TZ` in a container).
  - `AWM_BACKUP_KEEP`: how many of the newest files to keep per group (default 14, `0` = no count limit).
  - `AWM_BACKUP_MAX_AGE_DAYS`: delete files older than this many days (default 30, `0` = no age limit).

  Retention runs in the backup directory (`AWM_BACKUP_DIR`) on two groups: `awm-<stamp>.db.gz` (scheduled and `awm backup` default names) and `awm-deploy-<stamp>.db.gz` (deploy backups); raw `.db` files with the same names (older backups, `AWM_BACKUP_COMPRESS=off`) belong to the same group and are pruned together with the compressed ones. The newest file of each group is always kept. `awm backup-prune [--dir] [--db]` runs the same retention on demand (`scripts/deploy.mjs` calls it after each deploy backup). Pre-import and pre-restore copies (`awm-pre-import-*`, `awm-pre-restore-*`) and other files are never deleted. Every run writes `awm-backup-state.json` in the backup directory. `GET /api/health/details` (authenticated) shows the schedule under `backup`: the next run and the last result. Each run also records `backup.completed` or `backup.failed` in every project's activity, so webhooks can subscribe to these types (group "System").

  If the server is not running all the time, set `AWM_BACKUP_CRON=off` and use the OS scheduler instead, e.g. daily at 03:00:
  - Linux / macOS (`crontab -e`): `0 3 * * * cd /path/to/AgentWorkingManager && node packages/server/dist/cli.js backup >> ~/.awm/backup.log 2>&1`
  - Windows (once, in a terminal): `schtasks /Create /SC DAILY /ST 03:00 /TN "AWM backup" /TR "node C:\path\to\AgentWorkingManager\packages\server\dist\cli.js backup"`
- **Off-host copy.** `AWM_BACKUP_COPY` copies each new backup to another place. Unset or empty = no copy. Two forms:
  - An absolute directory without spaces, e.g. `/mnt/nas/awm`. The file is copied there and the same retention (`AWM_BACKUP_KEEP`, `AWM_BACKUP_MAX_AGE_DAYS`) runs in that directory.
  - Anything else is a shell command. `{file}` is replaced by the quoted path of the new backup, and the command also gets `$AWM_BACKUP_FILE`, e.g. `AWM_BACKUP_COPY='rsync -a {file} backup@nas:/srv/awm/'` or `AWM_BACKUP_COPY='scp {file} backup@nas:/srv/awm/'`.
  - `AWM_BACKUP_COPY_TIMEOUT_SEC` (default 600) kills a command that runs longer.
  - A failed copy keeps the local file. The run counts as failed: `backup.failed` with stage `copy`, and `stage: "copy"` in the state file.
  - The Docker image has no `rsync` and no `ssh`. In Docker, use a directory target on a bind mount. `docker-compose.yml` shows one, commented out.
- **Restore from the copy.** Put the file back into the backup directory: copy it with `rsync` / `scp` from the NAS, or in Docker use `docker cp <file> <container>:/data/backups/` (`/data` is the volume, so this works on a stopped container too). Then stop `awm serve` and run `awm import <file>` (a `.db.gz` is fine). In Docker, use the import steps above with the path where the file now is, then start the service again.

- **Docker / containers**: keep the database on a volume and write backups to a mounted path, e.g. `docker compose exec <active colour> node packages/server/dist/cli.js backup --out /data/backups/awm.db --force` (adjust the path to the image's layout and `AWM_DB_PATH`); a backup written to the container's own filesystem is lost with the container. For `import`, stop the service first and run the import in a one-off container on the same volume (`docker compose run --rm -T --no-deps --entrypoint node <service> packages/server/dist/cli.js import /data/backups/awm.db --yes`; the image's entrypoint already is `node packages/server/dist/cli.js`), then start the service again. `scripts/board-switch.mjs arrive` does all of this for the blue/green stack (see below).

**Maintenance.** `awm serve` runs a maintenance pass every 24 hours (`AWM_MAINTENANCE_HOURS`, `0` = off; the first pass one interval after start): `PRAGMA optimize`, `wal_checkpoint(TRUNCATE)` (shrinks `awm.db-wal` back to zero; `PASSIVE` when another process holds a read) and `VACUUM` only when at least 20 % of the pages and at least 1 MiB are free (after large deletes). Each pass logs one `sweeper` record (see "Operations"); a failure is logged and retried at the next pass. `VACUUM` briefly blocks the server and needs up to twice the database size in free disk space. Backup, import and maintenance are operational and deliberately bypass the services layer: they write no activity rows and send no live events (except scheduled backups, which record `backup.completed` / `backup.failed` in every project; activity is per project, and an import replaces the activity log itself); see [docs/CONTRACT.md](docs/CONTRACT.md#database-maintenance-backup-and-restore).

### One board for Windows and Linux

A board can serve the same repositories from several systems, e.g. Windows and Linux in a dual boot. Each project keeps its primary `rootPath` plus `rootPaths`, the checkouts on the other systems. An agent that registers from a checkout the board does not know yet adds it to the list automatically. The same repository under another folder name or on another machine also lands on the same project: agents send their `origin` remote (`git remote get-url origin`) and the board matches it before the project name. You can edit the list in Settings → General. Links, the CLI and the hooks match any of the roots. The UI opens files under the root of the browser's OS. See [docs/CONTRACT.md](docs/CONTRACT.md#root-paths).

The database itself has to be reachable from both systems. A Docker volume lives inside one OS: Docker Desktop keeps it in a WSL disk image, Linux keeps it under the Docker data root. Two installations therefore mean two separate boards. Pick one of these:

- **Move the board when you switch** (simplest, nothing shared live; the setup this repo uses): `scripts/board-switch.mjs leave` before you shut one system down, `arrive` after you boot the other. Only one copy is current at a time. See "Switching with board-switch.mjs" below.
- **Keep the live file on a shared NTFS drive.** Run the server against it with `--db` / `AWM_DB_PATH` on both systems, never on both at once (a dual boot guarantees that).
  - On Windows, run `awm serve --db D:\awm\awm.db` natively. Do not use Docker Desktop here: SQLite's WAL locking is not reliable on a Windows drive bind-mounted into a WSL2 container.
  - On Linux, mount the partition at a fixed path (`/etc/fstab`, `ntfs3`) and point a native `awm serve --db /mnt/shared/awm/awm.db` at it, or bind-mount that directory into the containers as `/data`. Snap Docker needs `sudo snap connect docker:removable-media` to see `/mnt` or `/media`.
  - Turn off Windows Fast Startup and hibernation. Otherwise the NTFS partition stays marked in use and Linux mounts it read-only.

#### Switching with board-switch.mjs

```bash
node scripts/board-switch.mjs leave  --to   /mnt/shared/awm     # before shutting down (Linux, Docker stack)
node scripts/board-switch.mjs arrive --from /mnt/shared/awm     # after booting; asks [y/N], --yes in scripts
node scripts/board-switch.mjs leave  --to D:\awm --native       # Windows with a native `awm serve` (PowerShell, repo root)
node scripts/board-switch.mjs arrive --from D:\awm --native     # stop `awm serve` first, start it again afterwards
node scripts\board-switch.mjs arrive --from D:\awm              # Windows with Docker Desktop instead
node scripts/board-switch.mjs arrive --from /mnt/shared/awm --dry-run   # print the steps only
```

- **leave** writes a consistent `awm backup` of the board to `<dir>/awm.db` (the previous one is kept as `awm.prev.db`) and a sidecar `<dir>/awm-switch.json` (host, OS, time, mode, project and task counts, size, sha256). The board keeps running and nothing in it changes, so run it last: whatever agents write after it is not in the file. In Docker mode the backup is taken inside the active colour (or a one-off container when none runs) and streamed out through `docker compose exec -T`, so no bind mount is needed (snap Docker cannot mount `/mnt` or `/media`).
- **arrive** prints the sidecar, refuses a file whose sha256 does not match it (an incomplete copy), and asks for confirmation (`--yes`; without a terminal it refuses). Docker mode then copies the file into the volume while the board still runs, stops the running colour (a planned stop of a few seconds, the only manual stop of a colour that is fine), runs `awm import` in a one-off container on the same volume and starts the colour again, also when the import failed. `--native` runs `packages/server/dist/cli.js import` directly (`--db`, else `AWM_DB_PATH` or `~/.awm/awm.db`; build first with `pnpm build`); it refuses while an `awm serve` answers on `AWM_PORT`.
- **Undo**: `import` keeps the replaced board as `awm-pre-import-<timestamp>.db.gz` in the backup directory (`/data/backups` in the volume, `<db dir>/backups` natively); import it back the same way (see "Docker / containers" above).
- Before **arrive**, check the time in the sidecar: an old file means `leave` was forgotten on the other system. Arriving it anyway throws away what was done here since then (it is still in the safety copy).
- `-p <project>`, `AWM_PORT` and `AWM_VOLUME` select a stack like `scripts/deploy.mjs` does. A Windows Docker Desktop install still on the old single-container layout (a container named `awm`) needs `node scripts/deploy.mjs --migrate-legacy` once first.

**One-time setup.**

1. **Shared partition.** Pick an NTFS partition both systems see (`lsblk -f` lists the candidates and their UUIDs) and mount it on Linux at a fixed path. This needs root, so it is done by hand: `sudo mkdir -p /mnt/shared`, add to `/etc/fstab` (the example is this repo's setup: `nvme0n1p1`, UUID `FE305011304FCF79`; use your partition's UUID)

   ```
   UUID=FE305011304FCF79  /mnt/shared  ntfs3  uid=1000,gid=1000,umask=077,nofail,x-systemd.automount  0  0
   ```

   then `sudo systemctl daemon-reload && sudo mount /mnt/shared` and `mkdir -p /mnt/shared/awm`. `uid`/`gid` are your user's (`id -u`, `id -g`); `umask=077` keeps the backups readable only by you (they hold the whole board, unencrypted); `nofail` boots fine without the disk. On Windows the same folder is e.g. `D:\awm` (the drive letter of that partition).
2. **Windows: turn off Fast Startup and hibernation** (`powercfg /h off` in an admin terminal). Otherwise Windows leaves the partition marked in use and Linux mounts it read-only or not at all.
3. **Windows board.** Run a native `awm serve` (`pnpm install && pnpm build`, `pnpm serve`; switch with `--native`), the setup this repo uses: it avoids Docker Desktop's WSL disk. Docker Desktop with this repo's compose stack also works (`node scripts/deploy.mjs` once from a checkout there, then switch without `--native`); both read the same switch file.
4. **First switch.** Run `leave` on the system that has the current board (today: Linux), boot the other and run `arrive`. The old board there (e.g. the stale Docker Desktop volume on Windows) is replaced; its data stays in the `awm-pre-import-*` safety copy. Once you have checked the result, an unused Windows stack can go: with the board native on Windows, `docker compose -p agentworkingmanager down` there and later `docker volume rm agentworkingmanager_awm-data` (on Windows only: on Linux that volume is the live board).

Recovering a board from Windows' Docker Desktop volume on Linux: the volume lives in `%LOCALAPPDATA%\Docker\wsl\disk\docker_data.vhdx`.
1. Copy the file, replay its log on the copy (`qemu-img check -r all`), convert it to raw (`qemu-img convert -O raw`) and replay the ext4 journal (`e2fsck -E journal_only`).
2. Read `/data/docker/volumes/agentworkingmanager_awm-data/_data/awm.db` together with `awm.db-wal` using `debugfs -R "dump ..."`.
3. Open the copy once with `sqlite3` to merge the WAL, then `awm import` it.

## Operations

### Live updates across processes

Writes made by another process on the same database (the other colour while a blue/green deploy overlaps, or a direct-DB CLI command such as `awm user`, `awm purge`, `awm import`) reach open board tabs through the event relay: every emitted live event is also written to the `server_events` table and each `awm serve` polls it every 500 ms (cheap: `PRAGMA data_version` skips the query when nothing changed). The leader deletes rows older than 5 minutes. `AWM_EVENT_RELAY=off` turns it off (one process only). Details: [docs/CONTRACT.md](docs/CONTRACT.md#event-relay-cross-process-live-events).

### Logging

`awm serve` writes structured log records, one per line: debug / info to stdout, warn / error to stderr. The logger is built in (`packages/server/src/log.ts`, no extra dependency).

- `AWM_LOG_FORMAT=json|pretty`: `json` writes one JSON object per line (`{"time","level","subsystem","msg",...fields}`), for `docker compose logs`, `jq` or a log shipper; `pretty` writes `HH:MM:SS.mmm LEVEL [subsystem] msg key=value` (colours on a terminal unless `NO_COLOR` is set). Default: `pretty` when stderr is a terminal, else `json`. The Docker stack sets `json`.
- `AWM_LOG_LEVEL=debug|info|warn|error|silent` (default `info`; an unknown value is `info`). In Docker: `AWM_LOG_LEVEL=debug node scripts/deploy.mjs`.
- `subsystem` names the part of the server: `server` (start, shutdown, leader election, watchers), `http` (access log, unhandled errors), `sweeper` (with `sweeper: stale|archive|notification|maintenance`), `scheduler`, `outbox` (notifications), `webhooks`, `mail`, `push`, `github` (PR status, commit metadata), `embeddings` (semantic search, sqlite-vec) and `agent-auth` (non-`ok` agent credential checks, with `agentId`, `outcome`, `transport`, `route`, `ip`, `user`).
- **Request id.** Every HTTP response carries `x-request-id` (the request's own one when it is 1..128 chars of `[A-Za-z0-9._-]`, else a generated id). Records about that request (the access log, an unhandled 500) carry the same `requestId`, plus `agentId` (from `x-awm-agent-id`) and `userId` when known, so a failing call from an agent or the UI can be found in the log: `docker compose -p agentworkingmanager logs awm-blue awm-green | grep <request id>`.
- **Access log.** One `http` record per request (`method`, `path`, `status`, `ms`, `requestId`, `agentId`, `userId`), at `debug`, or at `info` with `AWM_LOG=1`; `GET /api/health` (the health checks) stays at `debug`.

Examples:

```bash
AWM_LOG_FORMAT=pretty AWM_LOG_LEVEL=debug pnpm awm serve       # everything, readable
docker compose -p agentworkingmanager logs --no-log-prefix awm-blue | jq -c 'select(.level=="error")'
```

## Security notes

- The server binds to `127.0.0.1` by default and needs **no token** there: only programs on your machine can reach it.
- **API token.** As soon as it binds to another address (`--host 0.0.0.0`, `--host <LAN-IP>`), `/api` and `/mcp` require a bearer token from every non-loopback client. The token is `--token`, else `AWM_TOKEN`, else `~/.awm/token` (`$AWM_HOME/token`); when none exists the first start generates a random 256-bit token, saves it there (mode 0600) and prints it once with a `#token=` login link. Rotate it by editing or deleting the file and restarting (open browsers then show the token form again; MCP clients need the new value). `--no-auth` / `AWM_AUTH=off` turns this off with a warning: then anyone who can reach the port can read and change every task.
  - Clients on the server machine (Claude Code, the plugin, `awm task`, the browser at `localhost`, the Vite dev proxy) are exempt, because they connect from loopback (or from an address in `AWM_LOCAL_PEERS`, such as the Docker host for a container). `AWM_TOKEN_LOOPBACK=1` requires the token from them too; set it when a reverse proxy or tunnel on the same machine (nginx, ngrok, cloudflared, `tailscale serve`) forwards outside traffic, since that traffic arrives from loopback as well. For a proxy on another host or in another container, `AWM_TRUST_PROXY=<proxy address or subnet>` makes AWM use the client address from its `X-Forwarded-For` instead, so an outside client is not local; trust only the proxy (see docs/CONTRACT.md#reverse-proxy).
  - Browsers log in with `POST /api/auth`, which sets an HttpOnly, SameSite=Strict cookie for `/api` (30 days); the page never stores the token. MCP and CLI clients send `Authorization: Bearer <token>`.
  - There is no TLS: over plain HTTP the token can be sniffed on the network. Beyond a trusted LAN, put a TLS-terminating reverse proxy in front (and set `AWM_TOKEN_LOOPBACK=1` if it runs on the same machine).
  - The server token grants full access; `x-awm-agent-id` attribution is verified only with agent credentials (next bullet, `AWM_AGENT_AUTH`).
- **Agent credentials.** `x-awm-agent-id` on its own is only attribution. `register_agent` issues each agent a secret (returned once as `agentSecret` and `agentCredential` = `<agentId>.<agentSecret>`); the plugin stores it and hands the model the compound as its `agentId`, which the server accepts on MCP calls and REST (`x-awm-agent-id`). `AWM_AGENT_AUTH=off|warn|on` sets the verification (default `warn`: nothing is rejected, mismatches are logged and counted in `awm_agent_auth_total`; `on`: a missing or wrong credential is refused with 403 / an `isError` result). Lost secret: an admin issues a new one with `POST /api/agents/:id/secret` (the old one stops working). Switch to `on` only when every client runs plugin >= 0.66.0. In the Docker setup put `AWM_AGENT_AUTH=on` in the host `.env` (the compose file passes it to both colours) and run `node scripts/deploy.mjs`. Details in docs/CONTRACT.md "Agent credentials".
- **Named users.** Several people can share one board, each with their own token: the **Users** page (or `awm user add <name> --role member|viewer|admin`) creates a user and shows a login link (`http://<board>/#token=...`) once; send it privately. Only a SHA-256 hash of each token is stored. The server token becomes the first admin (`admin`, flagged "server token") at start. Roles: `admin` manages users, `member` reads and changes the board, `viewer` is read-only (403 on writes and on `/mcp`). **New login link** rotates a user's token (their old link and browser sessions stop working); **Deactivate** refuses it at once. Notes, messages, answers and activity then show who did it, and agents can address a question to one person (`ask_human` `toUser`). On a server without a token (the loopback default, or the Docker setup with `AWM_AUTH=off`) users only add names: requests without a login are still the anonymous local owner with full access, so roles protect nothing there; bind with a token when you need them enforced (the Docker setup has one by default). See [docs/CONTRACT.md](docs/CONTRACT.md#users).
- **Upgrade note**: if you already ran AWM with `--host <addr>`, the next start generates a token and remote clients get `401` until they are configured (browser: the printed link or the token form; Claude Code: see "Remote server" below). `--no-auth` restores the old behaviour.
- **Remote server** (Claude Code on another machine): the project is found by the repository's `origin` remote, so a clone in a differently named folder joins the same project. in the project run `awm init --url http://<server-ip>:4000/mcp --token-env` and set `AWM_TOKEN` (the content of `~/.awm/token` on the server) in the environment Claude Code starts in; `awm init --check` shows whether it is set. For the plugin, set `AWM_MCP_URL=http://<server-ip>:4000/mcp` and `AWM_TOKEN` in the environment Claude Code starts in: `.mcp.json` reads both, and the hooks fall back to `AWM_MCP_URL` (set `AWM_URL` only when the hooks should use a different origin; see the plugin README "Configuration"). If Claude Code offers an OAuth "Authenticate" for AWM, the token is missing or wrong: AWM has no OAuth (its `/.well-known/*` URLs answer 404).
- **Limits.** Request bodies on `/api` and `/mcp` are capped at 1 MiB (`AWM_MAX_BODY_BYTES`; 413; the project import endpoint has its own larger cap, `AWM_IMPORT_MAX_BYTES`, default 10 MiB) and each client IP gets 600 requests per minute on `/api` and another 600 on `/mcp` (`AWM_RATE_LIMIT`, `AWM_RATE_WINDOW_MS`; 429 + `Retry-After`); `0` turns a limit off and an invalid value stops `awm serve` at start. Clients on the server machine (loopback, or `AWM_LOCAL_PEERS`) are not rate-limited (set `AWM_RATE_LIMIT_LOOPBACK=1` behind a local reverse proxy or tunnel that is not in `AWM_TRUST_PROXY`); the WebSocket upgrade and the static UI are never limited. Each client is counted by its IP. `X-Forwarded-For` is believed only from a proxy listed in `AWM_TRUST_PROXY`; otherwise clients behind one NAT or proxy share a budget. The Docker setup trusts its own proxy (see "Docker (zero-downtime updates)"). See [docs/CONTRACT.md](docs/CONTRACT.md#limits).
- **Health probes and containers.** `GET /api/health` is public (no token, no rate limit) and answers `{"status":"ok","name":"awm","serverVersion":...,"protocolVersion":...}` (`/api/health?ready=1` answers 503 `"draining"` while the server shuts down, for load balancers); point Docker / Kubernetes readiness and liveness probes at it, not at `/api/projects` (that returns 401 on a non-loopback bind, so pods never become Ready and the liveness probe kills them). It still goes through the Host check: probe the container IP or `localhost`, which the wildcard-bind allowlist accepts, and do not set a custom `Host` header. When you bind `0.0.0.0` in a container, set `AWM_TOKEN` or keep `AWM_HOME` on the data volume; otherwise a new token is generated on every restart and all clients and browser logins break.
- Every request (UI, `/api`, `/mcp`) must carry an allowed `Host` header: localhost, 127.0.0.1, [::1], the bind host when it is a specific address, and for `0.0.0.0` / `::` the machine's interface IP addresses (not host names). This guards against DNS rebinding. `/api` and `/mcp` also enforce a CSRF check: state-changing requests that carry an `Origin` header must come from an allowed host or the Vite dev server (`localhost:5173`). Requests without `Origin` (curl, MCP clients) pass. Both checks run before the token check.
- **Metrics (`GET /metrics`).** Prometheus text with operational numbers only (request timings by route, queue sizes, WebSocket, sweeper and database size counters): no task, note or user content. It follows the same rule as `/api` (a token from non-loopback clients, loopback exempt unless `AWM_TOKEN_LOOPBACK=1`). `AWM_METRICS_TOKEN` is an extra bearer credential that opens only this route, so a scraper need not hold the API token. The route is never rate-limited, so scrapes do not use up the budget. See docs/DEPLOY.md "Monitoring with Prometheus".
- Data is stored unencrypted in the SQLite file (`~/.awm/awm.db` by default); don't put secrets in task notes. Webhook URLs (Slack / Discord URLs are secrets themselves), signing secrets and header values are stored there in plain text too; the API never returns them.
- **GitHub issues** use your GitHub token (env or `gh auth token`), kept in server memory only (never stored in SQLite, logged or returned). On a non-loopback `--host` the GitHub routes work only when the API token is on (the default) or with `AWM_GITHUB_REMOTE=1`; with `--no-auth` they answer 503, because anyone on the network could otherwise read your private issues or create issues as you. The GitHub token and the AWM API token are unrelated.
- **Outgoing webhooks** send board data off the machine. Anyone who can use the API can add a webhook (with `--no-auth` on a LAN address, anyone on that network); agents cannot, as there are no MCP tools for webhooks. Requests are SSRF-guarded: http(s) only, every resolved address is checked and the connection is pinned to it, redirects are not followed, link-local / cloud metadata addresses are always blocked, and loopback / private / LAN addresses only with `AWM_WEBHOOK_ALLOW_PRIVATE=1` (AWM's own port stays blocked even then). Proxy settings (`HTTPS_PROXY`) are not used.

## Development

```bash
pnpm test        # server + plugin tests (vitest)
pnpm typecheck   # tsc in all packages
pnpm lint        # Biome check, read-only; exits non-zero on any finding (the merge gate, no CI)
pnpm format      # Biome: formatting, safe fixes and import order (writes files)
pnpm build       # shared -> server -> web (sequential)
pnpm e2e         # build, then Playwright browser tests (Chromium) against a throwaway server
```

### Browser tests (Playwright)

The web unit tests render components to static markup in Node, so nothing there clicks, drags or keeps a WebSocket open. `packages/web/e2e` covers those paths in a real Chromium:

- `login`: the token form, a wrong token, the `awm_token` cookie, staying logged in after a reload.
- `create-task`: the project header's "New task" dialog, checked over REST and on the board.
- `palette`: search, a status action and "Open task" in the command palette.
- `kanban-dnd`: dragging a card to another column by its handle; the new status is checked over REST.
- `task-page`: adding a note on the task page.
- `ws-reconnect`: the server stops and starts again; the client reconnects, resyncs and shows a change made while it was offline.

`pnpm e2e` (repo root) builds everything and runs the specs. Each run starts the built server (`packages/server/dist/cli.js serve`) on 127.0.0.1 with a random port, a random `--token`, `AWM_TOKEN_LOOPBACK=1` (so the login form is used) and a database in a temp dir, and deletes the temp dir afterwards; your `~/.awm` is never touched. `pnpm --filter @awm/web e2e` reruns the specs without building (rebuild the web package after changing `src`). Extra arguments go to `playwright test`, e.g. `pnpm e2e -- e2e/login.spec.ts` or `--repeat-each=3`.

Playwright is pinned to 1.49.1 (Chromium build 1148). If that browser is missing, run `pnpm --filter @awm/web exec playwright install chromium` once. On a failure the trace and screenshot are kept in `packages/web/test-results` (`pnpm --filter @awm/web exec playwright show-trace <trace.zip>`). There is no CI: run `pnpm e2e` locally as an optional check before merging web changes.

```
packages/
  shared/   zod schemas + types shared by server and web (the contract)
  server/   Hono app, MCP server, services, Drizzle/better-sqlite3 DB, CLI (awm)
    src/db        schema + migrations
    src/services  business logic + activity log + event bus emits
    src/mcp       MCP server and tools
    src/http      REST routes, WebSocket, origin/host guards
    src/cli       `awm init` (and CLAUDE.md block), `awm export`, `awm backup` / `awm import`, `awm purge`, REST-client `awm task` / `awm status`
  web/      React + Vite + Tailwind + TanStack Query UI
docs/CONTRACT.md  REST/WebSocket/activity contract
plugin/           Claude Code plugin (MCP config, hooks, skills); .claude-plugin/marketplace.json lists it
```
