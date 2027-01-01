# AgentWorkingManager (AWM)

AWM is a local task board for Claude Code agents. Agents talk to it over MCP (HTTP) to register themselves, plan work as tasks with subtasks, tick off steps and leave notes; you watch (and edit) everything live in a React web UI. Data lives in a PostgreSQL database, everything runs on your machine.

```
 Claude Code agent(s)                          Browser (React UI)
        |                                            ^
        |  MCP over HTTP  (POST /mcp)                |  WS   (GET /api/ws)
        v                                            |  REST (GET/POST/PATCH /api/...)
 +--------------------------------------------------------------+
 |  AWM server (Rust, axum)                                     |
 |    /mcp  -->  MCP tools --+                                  |
 |    /api  -->  REST routes-+--> services --> PostgreSQL       |
 |                                   |                          |
 |                                   +--> event bus --> WS      |
 +--------------------------------------------------------------+
```

## Requirements

- Node.js >= 20 and pnpm 10+ (`npm i -g pnpm`): the web UI, the plugin's tests and the scripts
- Rust (the toolchain pinned in `rust-toolchain.toml`) with a C compiler, or Docker: the server. `node scripts/cargo.mjs` uses a native `cargo` when a C compiler exists and the `awm-rust:dev` Docker image (`scripts/rust-dev.Dockerfile`) otherwise.
- PostgreSQL 17, the only database: its own install ([docs/INSTALL-NATIVE.md](docs/INSTALL-NATIVE.md#postgresql-17)) or the compose service ([docs/DEPLOY.md](docs/DEPLOY.md#postgresql)). `awm serve` and every command that opens the database need `AWM_DATABASE_URL`.

## Install & run

```bash
pnpm install
pnpm build                                            # shared types + web UI (packages/web/dist)
node scripts/cargo.mjs build --release -p awm-cli     # the server: target/release/awm
export AWM_DATABASE_URL=postgres://awm:<password>@127.0.0.1:5432/awm
pnpm serve          # same as: node scripts/cargo.mjs run --release -p awm-cli -- serve
```

Open http://localhost:4000 (the server serves the built UI, the REST API and the MCP endpoint on one port). The server finds the built UI through `AWM_STATIC_DIR`, else the first of these that has an `index.html`: `web/` next to the executable (a release archive), `packages/web/dist` of the checkout the executable was built in (`target/<profile>/awm`), `packages/web/dist` of the working directory, and `../web/dist`. When none exists it serves a "UI not built" page; the API and MCP endpoint work anyway.

Dev mode:

```bash
pnpm serve          # server on :4000 (there is no watch mode: rerun it after a server change)
pnpm dev            # Vite UI on :5173 (proxies /api and /mcp to :4000) + the shared types in watch mode
```

### Docker (zero-downtime updates)

`docker-compose.yml` runs a Caddy `proxy` (the only published port, `127.0.0.1:4000` by default) in front of two identical server containers, `awm-blue` and `awm-green`, which share one `postgres` service and one data volume (`agentworkingmanager_awm-data`; the compose project name is pinned, so any folder or git worktree reuses it). Set `AWM_PG_PASSWORD` in the `.env` next to it first ([docs/DEPLOY.md](docs/DEPLOY.md#postgresql)). Only one colour runs in steady state. `node scripts/deploy.mjs` is the only way to update:

```bash
node scripts/deploy.mjs                    # build, back up, start the idle colour, wait healthy, drain the old one
node scripts/deploy.mjs --dry-run          # print the docker commands only
node scripts/deploy.mjs --no-build --no-backup
node scripts/deploy.mjs --no-prune         # keep dangling images and old build cache
node scripts/deploy.mjs --skip-disk-check  # build even under AWM_DEPLOY_MIN_FREE_GB (only warns)
```

Flow: a free-space check, tag the image the active colour runs as `awm:previous` (with `--no-build` only when `awm:local` no longer is that image, e.g. after a `docker load` or a rollback tag), `docker compose build`, a backup inside the active container (`/data/backups/awm-deploy-<timestamp>.dump`, a `pg_dump` archive) followed by `awm backup-prune` there (the same retention as the scheduled backup, with the container's `AWM_BACKUP_KEEP` / `AWM_BACKUP_MAX_AGE_DAYS`; best effort, a failure only warns, and an image from before the command is simply not pruned that once), start the idle colour and wait for its Docker health (120 s; if it never gets healthy its logs are printed, it is removed and the old colour keeps serving), make sure the proxy runs, `docker compose stop -t 40` the old colour (SIGTERM, the server drains in-flight requests; see `AWM_DRAIN_DELAY_MS` / `AWM_DRAIN_TIMEOUT_MS` in docs/CONTRACT.md), then check `/api/health` through the proxy and prune (see Disk space). Caddy health-checks both colours every second on `/api/health?ready=1` (503 while a colour drains; plain `/api/health` stays 200, so clients and hooks never see the drain) and holds requests up to 15 s while none is healthy; it starts fine with a colour stopped.

- **Caddyfile changes**: the proxy is its own image (`awm-proxy:local`, `deploy/Dockerfile.proxy`) with `deploy/Caddyfile` baked in, so it does not depend on the checkout that deployed it, and a normal deploy never recreates it. Apply a Caddyfile change with `node scripts/deploy.mjs --proxy` (rebuilds and recreates the proxy; ~1 s gap while the port changes hands, the only way since the Caddy admin API is off). The image is built automatically when it does not exist yet (first deploy).
- **Host `.env` from a git worktree**: compose reads the `.env` next to `docker-compose.yml`, which a linked git worktree (e.g. an agent's `.claude/worktrees/agent-*`) does not have. When the checkout running the script has no `.env`, `deploy.mjs` passes the main checkout's `.env` to every compose call with `--env-file` (found through the worktree's `.git` file), so a worktree deploy keeps `AWM_AUTH`, `AWM_RATE_LIMIT`, `AWM_ALLOWED_HOSTS` and the rest; the first `[deploy] env file:` line names the file used, or says that compose defaults apply when there is none.
- **Which colour is active**: the proxy adds an `X-AWM-Upstream` response header (`curl -si http://127.0.0.1:4000/api/health | grep -i x-awm-upstream`), or `docker compose ps`.
- **Model prices**: `docker-compose.yml` passes `AWM_MODEL_PRICES` through to the containers (empty = the built-in table). Export it, or put it in the `.env`, before `node scripts/deploy.mjs`, the same way as `AWM_SMTP_URL`; the next deploy applies it.
- **Disk space**: a full root filesystem truncates files mid-write and fails the build half way, so before every build (`--no-build` skips it) the script reads the free space of the repo and Docker data-root filesystems. Under `AWM_DEPLOY_WARN_FREE_GB` (default 10) it warns and first prunes this project's dangling images and build cache older than 24 h; if the space is still under `AWM_DEPLOY_MIN_FREE_GB` (default 3) it refuses to build (`--skip-disk-check` turns that into a warning; `--dry-run` prints "would refuse"). After a successful deploy it runs `docker image prune -f --filter label=com.docker.compose.project=<project>` (dangling images of this compose project only) and `docker builder prune -f --filter until=168h`; `--no-prune` skips both. Tagged images are never pruned: `awm:local` (the active colour) and `awm:previous`, the image the previous colour ran, tagged before each build because with Docker's containerd image store an image that loses its last tag disappears at once, even while a container still runs from it (real board only; a `-p` test stack never moves that tag). Manual cleanup when the disk is still full: `docker system df` (what takes the space), `docker builder prune -f` (all build cache; the next build is slower), `docker image prune -f` (all dangling images on the host), `docker image ls` for old tags to `docker image rm` by hand, and stale agent git worktrees and merged branches (`node scripts/cleanup-worktrees.mjs`, see "Cleaning up worktrees and merged branches" below). Never `docker system prune --volumes` or remove the `agentworkingmanager_awm-data` or `agentworkingmanager_awm-pg-data` volume. Backups on the data volume (`/data/backups`) are `.dump` files pruned by retention (see "Backup & restore") (the deploy runs that retention itself right after its backup, `awm backup-prune`, instead of waiting for the 03:00 run; by hand: `docker compose exec -T awm-blue awm backup-prune`).
- **Rollback**: check out the older revision and run `node scripts/deploy.mjs`, or, without a build, `docker tag awm:previous awm:local && node scripts/deploy.mjs --no-build` (the image the colour before the last deploy ran). Migrations are expand/contract so the previous version can run on the migrated database (docs/CONTRACT.md); a restore from `/data/backups` (`awm import`, see Backup & restore) is the last resort.
- **Deploy an image built on another machine** (no registry, no TCP Docker socket): the Docker CLI can drive the host's daemon over SSH, so the host only needs an SSH server (`sudo apt install openssh-server && sudo systemctl enable --now ssh`; key auth from the other machine with `ssh-copy-id <user>@<host>`) and the login user in the `docker` group. On the other machine, once: `docker context create awm-host --docker "host=ssh://<user>@<host-or-ip>"` (`docker --context awm-host info` tests it; Windows uses its built-in OpenSSH client). Then either load a local build, `docker save awm:local | docker --context awm-host load`, or build on the host directly, `docker --context awm-host build -t awm:local .` (the build context is uploaded over SSH). Finish with `ssh <user>@<host> 'cd ~/AgentWorkingManager && node scripts/deploy.mjs --no-build'`: the usual blue/green switch and backup without a build on the host; because the load moved the `awm:local` tag, the script first tags the image the active colour still runs as `awm:previous` (rollback), as a build would.
- **Test stack** (does not touch the real board): `AWM_PORT=4100 AWM_VOLUME=awm-zdtest-data node scripts/deploy.mjs --project awm-zdtest`, remove with `AWM_PORT=4100 AWM_VOLUME=awm-zdtest-data docker compose -p awm-zdtest down -v` (always with the volume variable: without it `down -v` resolves the real board's volume name). The host port must equal `AWM_PORT` (Host allowlist); Caddy passes the `Host` header through unchanged.
- **Open the board on the LAN**: the Docker setup asks for an API token (see "Security notes"). The server generates it on the first start into `/data/token` on the data volume, which both colours share. Read it with `docker compose -p agentworkingmanager exec awm-blue cat /data/token` (the container has no terminal, so its log names the token file, not a `#token=` link). Clients on this machine that reach the board at `localhost` need no token. LAN clients need it: open the login link or paste the token into the form, and set `AWM_TOKEN` for the plugin, hooks and MCP clients on other machines. A client on this machine that uses the host's LAN IP arrives with that IP and needs the token too (or add the IP to `AWM_LOCAL_PEERS`). Docker Desktop, rootless Docker, other Docker VMs and IPv6 binds do not preserve client addresses: connections arrive from the gateway, which `AWM_LOCAL_PEERS=gateway` treats as local. With `AWM_BIND` beyond loopback the server therefore ignores that default, so after a plain `docker compose up` clients on this machine need the token too. `deploy.mjs` sets `gateway` again when it can tell that the daemon is native Linux (not a VM, Docker Desktop or rootless, IPv4 bind) and leaves it empty (with a warning) otherwise; with `iptables: false` in the daemon set `AWM_LOCAL_PEERS=` yourself. Set `AWM_LOCAL_PEERS` in `.env` to choose yourself. Only on a network you fully trust, `AWM_AUTH=off` turns the token off. Put the settings in a `.env` next to `docker-compose.yml` (gitignored; compose reads it on every deploy):

  ```bash
  AWM_PG_PASSWORD=<openssl rand -hex 24>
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

### Search and `recall`

Search is full-text only (PostgreSQL, ranked by `ts_rank`; accents are ignored). Embeddings and semantic search were dropped (ADR-8): there is no embedding worker, no vector table and no `llm` (Ollama) service any more, and the `AWM_EMBED*` / `AWM_LLM_*` settings are gone. The MCP tool `recall` runs the keyword search and answers `mode: "fts"`; `GET /api/search` has no `mode` parameter (an older client that sends one is answered normally). `GET /api/health` always reports `"embeddings":{"enabled":false,"ready":false}`.

## Web UI

- **Layout**: a sidebar with the global pages (**Projects** `/`, **Overview** `/overview`, **Inbox** `/inbox` with the open-question count, **Agents** `/agents`, **Users** `/users`) and the projects; a project opens on its tabs **Board** (`/projects/:id`, kanban with drag-and-drop; the "Group" menu splits it into swimlane rows by agent, priority, label or milestone, and dropping a card into another row sets that value), **List** (`/projects/:id/list`, rows with the filter pills and the activity aside), **Graph** (`/projects/:id/graph`, the `blockedBy` dependency graph with the critical path; drag from one task to another, or press Enter on a task's handle and then on the other task, to add a dependency; milestone filter, done tasks hidden unless "Show done"), **Milestones** (`/projects/:id/milestones`, progress per milestone and "Show tasks"), **Sprints** (`/projects/:id/sprints`), **Timeline**, **Metrics**, **Notes** (project notes + messages) and **Settings** (general fields, definition of done, templates, milestones, webhooks, GitHub, export and trash). On a phone the sidebar folds into a top bar. The List / Board choice is the route (no toggle to remember).
- **Inbox** (`/inbox`): every open question across projects in a two-pane view: pick a row, answer with an option or a note, or dismiss; the Answered tab keeps the history. The Overview's "need your input" tile and a task's question chip deep-link to it (`?question=<id>`).
- **Review gate** (Settings > Review gate, off by default): agents finish tasks with **In review** instead of Done; you approve them (with the Definition-of-Done items you verified) or send them back with a comment, which becomes a note and a direct message to the agent. Tasks run by `awm worker` always wait for your review, also with the gate off. Tasks waiting for you show in an In review Board column, the task page's review panel, the Overview and the Inbox **To review** tab. See [docs/CONTRACT.md](docs/CONTRACT.md#review-gate).
- **Cost**: the Metrics tab has a Cost card (the estimated USD of the window from the captured tokens: total, per agent, per model, top tasks, and the price table in use), and a task with priced subtask effort shows a Cost row in its properties; see docs/CONTRACT.md "Subtask effort".
- **Agents** (`/agents`): every registered agent with its state (live / idle / stale), current task, session length and last seen; orphaned tasks get a banner with Unassign.
- **Workers**: the Agents page has a Workers section (one row per `awm worker` slot with its host, state, current task and phase, and Pause / Stop buttons) and a worker runs card per task (attempts, outcome, PR link, log hint); task cards of a task a worker runs show a phase chip (worktree, agent, waiting, paused, push, review) that turns amber after 5 minutes without output. See [Workers](#workers-awm-worker).
- **Theme**: the sidebar footer button cycles System / Light / Dark (remembered per browser in `localStorage['awm.theme']`; System follows the OS setting live).
- **Search** (the sidebar search icon): a command palette that searches tasks, handoffs, subtasks, note entries, messages and project notes in every project (diacritics ignored, word prefixes, a task id finds that task) and matches project names; the search is full-text only (see "Search and `recall`"). `↑` / `↓` move, `Enter` opens, `→` opens the selected task's actions: open, copy id, set the status or milestone, toggle labels; `Esc` goes back.
- The UI has no global keyboard shortcuts. Standard keyboard use works: Tab / Enter / Space on controls, `Esc` closes dialogs and cancels a pending Graph connection, Alt+Arrow keys move a focused Board card.

### View from your phone (LAN)

The UI ships a web app manifest and icons, so "Add to Home Screen" gives an "AWM" icon that opens the board full screen.

With the Docker setup see "Docker (zero-downtime updates)" > "Open the board on the LAN" instead. For `awm serve`:

1. Start the server on all interfaces or on your computer's LAN address: `pnpm awm serve --host 0.0.0.0` (or `--host 192.168.1.20`; your IP from `ipconfig` / `ip addr`). A wildcard bind accepts the machine's interface IPs as `Host`, so `http://<LAN-IP>:4000` works; host names such as `mybox.local` are still refused (DNS-rebinding guard).
2. A non-loopback bind requires an API token (see "Security notes"). On the first start the server generates one, saves it to `~/.awm/token` and, in a terminal, prints a login link: `auth: UI: http://192.168.1.20:4000/#token=...` (with `--host 0.0.0.0` it says `localhost`: put the LAN IP there). Without a terminal the log only names the token file.
3. On a phone in the same Wi-Fi open that link (it logs in, sets a 30-day cookie and removes the token from the address bar), or open `http://<LAN-IP>:4000` and paste the token into the "This AWM server requires a token" form. Then use "Add to Home Screen" (iOS Safari: Share menu; Android Chrome: menu).

Caveats: the token travels in clear text over plain HTTP, so only do this on a network you trust (or use HTTPS, below). Over plain HTTP Chrome offers a home-screen shortcut rather than a full install, and notifications, Web Push and the offline mode are unavailable (browsers allow service workers only on HTTPS or `localhost`). The UI on the server machine itself (`http://localhost:4000`) and `pnpm dev` need no token.

### HTTPS, Web Push and offline mode

Over HTTPS (or on `localhost`) the built UI registers a service worker (`/sw.js`):

- **Web Push**: in the bell dialog, "Also when no AWM tab is open (Web Push)" subscribes this browser; the server then pushes the checked event kinds (needs input, blocked, done, ...) even with every AWM tab closed (or from the installed app on a phone). A click opens the task. The server's VAPID keys are generated on first start into `vapid.json` next to the database (`~/.awm/vapid.json`; in Docker `/data/vapid.json` on the volume, shared by both colours), or come from `AWM_VAPID_PUBLIC_KEY` / `AWM_VAPID_PRIVATE_KEY`. Set `AWM_VAPID_SUBJECT=mailto:you@example.com` if a push service (Apple) wants a real contact. `awm serve --no-push` / `AWM_PUSH=off` turns it off. The push messages go through the browser vendor's push service (Google, Mozilla, Apple), with the notification text end-to-end encrypted.
- **Offline**: the last answers of the board, list, Overview and the other read views are kept in the browser, so the installed app opens without a connection and shows a banner "Offline, data from ...". Nothing can be changed while offline; signing out clears the copy.

HTTPS for a LAN or remote board:

- **Reverse proxy (recommended)**: terminate TLS in Caddy or nginx and forward to `awm serve` on loopback. With Caddy and a name that resolves to the machine (`board.example.com`, or a Tailscale `*.ts.net` name with its certificate):

  ```
  board.example.com {
      reverse_proxy 127.0.0.1:4000
  }
  ```

  Start AWM with `AWM_ALLOWED_HOSTS=board.example.com` (comma-separated; the DNS-rebinding / CSRF guards otherwise accept only `localhost` and IP literals as `Host` / `Origin`), `AWM_TOKEN_LOOPBACK=1` (the proxy reaches AWM from loopback, so without it every client through the proxy would skip the token) and `AWM_PUBLIC_URL=https://board.example.com` for links in webhook messages.
- **Built in**: `awm serve --host 0.0.0.0 --tls-cert board.crt --tls-key board.key` (env `AWM_TLS_CERT` / `AWM_TLS_KEY`; PEM files, the certificate file holds the whole chain, both are required). The port then speaks HTTPS only (TLS 1.2 / 1.3, HTTP/1.1); a plain HTTP request on it is refused. A file that cannot be read or parsed, or a key that does not match the certificate, stops the server at start-up. The files are read once: restart after renewing the certificate. The certificate must be one the clients trust: `awm task` / `awm status` and the plugin then need `AWM_URL` / `AWM_MCP_URL` with `https://` (a private CA goes into the system store, and into `NODE_EXTRA_CA_CERTS` for the plugin's Node hooks). Set `AWM_PUBLIC_URL=https://...` and `AWM_ALLOWED_HOSTS` for a host name. Not for the Docker setup: keep TLS in front of the Caddy `proxy`, the containers' health checks speak plain HTTP.

### Email

Set `AWM_SMTP_URL` (e.g. `smtps://user:pass@smtp.example.com`, or `smtp://...:587` for STARTTLS; percent-encode special characters in the user and password) and optionally `AWM_MAIL_FROM` (default `AWM <awm@localhost>`) to turn on the email channel; unset, every email control stays hidden and nothing is queued. The URL is a secret: it is read from the environment only and never logged (the startup line shows `mail: SMTP on (host:port, from ...)`). In Docker, export both before `node scripts/deploy.mjs` (`docker-compose.yml` passes them through). Then:

- each user adds an address at `/settings/notifications` (admins can set it on the Users page, or `awm user email <name> <addr>`) and sends a test mail from there;
- the `email` column of the notification settings mails the chosen events: close events are merged into one mail every 2 minutes, a question for you (needs input) is mailed at once;
- the "Project digest (email)" row opts into the project digest: every scheduled digest (and "Send now") is also mailed to the users who checked it, next to its webhook;
- admins see the outbox and its failures on the Users page and can retry a failed mail. Failed sends are retried after 1 min, 5 min, 30 min and 2 h; the log keeps 30 days. See [docs/CONTRACT.md](docs/CONTRACT.md#email).

## CLI reference

```
awm serve    [-p, --port <n>] [--host <addr>] [--stale-after <min>] [--archive-after-days <n>] [--token <t>] [--no-auth] [--open] [--no-push]
awm migrate
awm init     [targetDir] [--url <url>] [--hooks [stop|pretool|all|none]] [--statusline [none]] [--no-repo-settings] [--no-permissions] [--plugin-dir <path>] [--token [value] | --token-env [var] | --no-token] [--remove] [--check] [--force]
awm init     [targetDir] --git-hook [--url <url>] [--remove]     (git post-commit hook that runs `awm task link-commit`)
awm export   [project] [-f, --format <md|json>] [--since <date>] [--until <date>] [--subtasks] [--no-archived] [-o, --out <file>]
awm export   [project] --all [-f, --format <json|csv>] [--scope all|open|done] [--documents] [--no-archived] [-o, --out <file>]
awm backup   [-o, --out <file>] [--force]
awm import   <file> [-p, --port <n>] [-y, --yes]
awm purge    (--older-than <days> | --all) [--project <name|id>] [--dry-run]
awm backfill-links [--dry-run]
awm user add <name> [--role admin|member|viewer] [--email <addr>] [--url <board>]   (prints the login link once)
awm user invite [--role admin|member|viewer] [--project <name...>] [--email <addr>] [--url <board>]   (prints a single-use invite link once)
awm user list | link <name> | email <name> <addr|none> | deactivate <name> | activate <name>
awm user grant <name> <project> [--role member|owner] | revoke <name> <project> | access <project> [--visibility open|restricted]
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
awm worker   [--project <name|id>] [--label <name>] [--root <dir>] [--base <branch>] [--concurrency <n>] [--model <m>] [--permission-mode <mode>] [--allowed-tools <l>] [--disallowed-tools <l>] [--max-turns <n>] [--max-budget-usd <usd>] [--max-attempts <n>] [--step-timeout <min>] [--run-timeout <min>] [--question-timeout <min>] [--poll <sec>] [--pr github|none] [--setup <cmd>] [--plugin-dir <dir>] [--sandbox none|docker] [--sandbox-image <ref>] [--sandbox-network <name>] [--sandbox-proxy <url>] [--docker-bin <bin>] [--once] [--dry-run] [--set-review-gate] [--url <url>] [--token <t>]
awm --version
(every task / status command also takes --token <t>)
```

| Command | Description |
|---|---|
| `serve` | Start the server (REST API, MCP endpoint, web UI). `-p, --port <n>` port (env `AWM_PORT`, default 4000); `--host <addr>` interface to bind (env `AWM_HOST`, default `127.0.0.1`); the database is `AWM_DATABASE_URL` (required: without it the command exits with a message); `--stale-after <min>` minutes without a call before an agent is marked stale and its open tasks orphaned (env `AWM_STALE_AFTER_MIN`, default 15; `0` disables staleness; otherwise at least 2); `--archive-after-days <n>` archive done tasks untouched for this many days, at start and hourly (env `AWM_ARCHIVE_AFTER_DAYS`, default 14; `0` disables it); `--token <t>` API token for `/api` and `/mcp` (env `AWM_TOKEN`, else the file `~/.awm/token`; generated there on the first non-loopback start; at least 16 printable characters); `--no-auth` turns the token off (env `AWM_AUTH=off`; prints a warning on a non-loopback bind); `--open` open the UI in the default browser. |
| `migrate` | Open the database, apply pending migrations and print a summary. (`serve` also migrates on start.) |
| `init` | Configure a project for AWM: merge `.mcp.json` and add or upgrade the agent protocol block in `CLAUDE.md`. `targetDir` defaults to `.`; `--url` is the MCP endpoint (default `http://localhost:4000/mcp`). `--hooks [sets]` also writes Claude Code hooks into `<targetDir>/.claude/settings.local.json` that run the plugin's native client from this AWM checkout: `stop` (the default for a bare `--hooks`: state capture + Stop reminders), `pretool` (state capture + `git commit` reminder + commit auto-link + push gate + test results), `all` (every plugin hook), comma lists allowed, `none` removes them; put `targetDir` before `--hooks`. Plain re-runs refresh installed hooks (paths, `--url`). `--statusline [none]` adds the AWM statusline segment as a project-local `statusLine` entry in the same `.claude/settings.local.json` (`none` removes it; a statusLine of your own is never replaced). Unless `--no-repo-settings` is given, a missing `.claude/awm.json` is created with the plugin defaults (never overwritten). Unless `--no-permissions` is given, `mcp__plugin_awm_awm__*` and `mcp__awm__*` are added to `permissions.allow` in the shared `<targetDir>/.claude/settings.json` (missing rules only; other entries, `deny` and `ask` stay; commit the file), so Claude Code's auto mode never denies board writes such as `update_subtask` as external system writes; a `settings.json` that is not valid JSON, or whose `permissions` is not an object or `allow` not an array, is left alone with a warning. `--plugin-dir <path>` points at the `plugin/` directory when `awm` does not run from the checkout (env `AWM_PLUGIN_DIR`). `--remove` undoes everything init wrote (`mcpServers.awm`, the CLAUDE.md block, the AWM hooks and statusline, and a `.claude/awm.json` that still has the default values in the default key order; files left empty are deleted). `--check` only reports the block state (`missing`, `current`, `outdated`, `modified`, `newer`, `corrupt`) and the hooks state (`none`, `current`, `outdated`, or unverifiable), prints the statusline state and whether `.claude/awm.json` is absent, valid or invalid (both informational: the exit code ignores them), and writes nothing; exit 0 = current, 1 = `awm init` would fix it (block, or outdated hooks), 2 = needs attention. `--force` replaces a block written by a newer awm. A corrupt block (start marker without end, or two start markers) is never touched. For a server that requires a token: `--token-env [VAR]` writes `"Authorization": "Bearer ${VAR}"` (default `AWM_TOKEN`; Claude Code reads the variable when it starts; recommended, no secret in the file), `--token [value]` writes the token itself (without a value: the local `~/.awm/token`; prints a warning, keep that `.mcp.json` out of git), `--no-token` removes the header; re-runs without these flags keep the existing headers. `--check` also prints the token header state (informational). |
| `export` | Print a changelog of a project's done tasks (release notes), read straight from the database (no running server needed). `project` = name (case-insensitive) or id, optional when the database has exactly one project. `-f, --format` `md` (default: grouped by completion day, UTC, newest first; agent in parentheses; short SHAs of linked commits; `_(n subtasks not done)_` markers) or `json` (the `ProjectChangelog` of the REST endpoint). `--since` / `--until` `YYYY-MM-DD` (inclusive UTC days) or ISO-8601 times, on the completion time. `--subtasks` lists each task's done subtasks; `--no-archived` leaves archived tasks out (included by default). `-o, --out <file>` writes the file (one line on stderr) instead of stdout. Same output as the web Export dialog. Example: `pnpm awm export AgentWorkingManager --since 2026-10-01 -o CHANGELOG-oct.md`. |
| `backup` | Write a consistent snapshot of the database with `pg_dump`, safe while the server runs. `-o, --out <file>` (default `<AWM_HOME>/backups/awm-YYYYMMDD-HHmmss.dump`, or `AWM_BACKUP_DIR`); an existing file is refused unless `--force`. Needs the PostgreSQL 17 client tools (`AWM_PG_DUMP` / `AWM_PG_RESTORE` override them). Prints `Backup written: <path> (<size>; N projects, M tasks)`; exit 1 on any error. See "Backup & restore". |
| `import` | Replace the database with a `.dump` written by `awm backup` (a full replace, not a merge). Stop the server first: it refuses while one runs (`--port`, env `AWM_PORT`, default 4000). The file is checked, the current database is saved as `awm-pre-import-<timestamp>.dump` in the backup directory, and the restore runs in one transaction. A backup of a newer release is refused, and so is one from before the database's last migration: import that into an empty database. Asks `[y/N]`; `-y, --yes` skips the question and is required when stdin is not a terminal. Afterwards restart `awm serve`; agents call `register_agent` again. |
| `purge` | Permanently remove trashed (soft-deleted) tasks and subtasks, read straight from the database (works with the server running or stopped). Exactly one of `--older-than <days>` (items deleted at least that many days ago; `30` is a sensible choice) and `--all` (the whole trash); `--project <name\|id>` limits it to one project; `--dry-run` only prints what would go. A purged task takes its subtasks, questions and notes history with it; its activity entries stay in the feed as plain text (no longer links), and each project gets one "purged N tasks and M subtasks" entry. Open browser tabs show the result on their next refresh. Prints one line per project and a total. |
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
| `--version` | Prints the server version and the agent protocol it speaks, e.g. `0.1.0 (protocol <n>)`. |

Environment variables: `AWM_DATABASE_URL` (`postgres://user:password@host:port/db`, required), `AWM_PG_DUMP` / `AWM_PG_RESTORE` (the client tools of `awm backup` / `import`), `AWM_PORT`, `AWM_HOST`, `AWM_STALE_AFTER_MIN`, `AWM_ARCHIVE_AFTER_DAYS`, `AWM_INBOX_BACKLOG_MINUTES` (how far back a newly registered agent's inbox reaches: messages older than this many minutes are read from the start, default 60, `0` = none; see docs/CONTRACT.md "Messages"), `AWM_MESSAGE_RETENTION_DAYS` (the leader's hourly sweep deletes agent broadcasts older than this, default 14, fractions allowed, `off` or `0` = keep them; human and direct messages are kept), `AWM_EVENT_RELAY=off` (no cross-process live events; see "Live updates across processes"), `AWM_BACKUP_DIR` (default directory of `awm backup` and of the import and board-restore safety copies, default `<AWM_HOME>/backups`), `AWM_BACKUP_CRON` (scheduled backups of `awm serve`, default `0 3 * * *`, `off` disables), `AWM_BACKUP_TZ` (cron time zone, default the process zone), `AWM_BACKUP_KEEP` (newest files kept per group, default 14), `AWM_BACKUP_MAX_AGE_DAYS` (default 30), `AWM_BACKUP_COPY` (off-host copy: a directory or a shell command with `{file}`) and `AWM_BACKUP_COPY_TIMEOUT_SEC` (default 600, see "Backup & restore"), for logging `AWM_LOG_LEVEL` (`debug|info|warn|error|silent`, default `info`), `AWM_LOG_FORMAT` (`json|pretty`, default `pretty` on a terminal, else `json`) and `AWM_LOG=1` (access log of every HTTP request at `info`; see "Operations"), for request limits on `/api` and `/mcp` `AWM_MAX_BODY_BYTES` (max request body, default 1048576 = 1 MiB, `0` = off), `AWM_IMPORT_MAX_BYTES` (max body of `POST /api/projects/:id/import` only, default 10485760 = 10 MiB, `0` = off; that path gets the larger of the two caps), `AWM_RATE_LIMIT` (requests per client IP per window, counted separately for `/api` and `/mcp`, default 600, `0` = off), `AWM_RATE_WINDOW_MS` (default 60000) and `AWM_RATE_LIMIT_LOOPBACK=1` (rate-limit local clients too, i.e. loopback and `AWM_LOCAL_PEERS`; see "Security notes"), for outgoing webhooks `AWM_WEBHOOK_ALLOW_PRIVATE=1` (allow targets on loopback / private / LAN addresses, e.g. a self-hosted ntfy; off by default) and `AWM_PUBLIC_URL` (base URL for the task links in webhook messages, e.g. `http://192.168.1.20:4000`; default the server's own URL), for GitHub issues `AWM_GITHUB_TOKEN` (else `GH_TOKEN` / `GITHUB_TOKEN`, else `gh auth token`) and `AWM_GITHUB_REMOTE=1` (allow GitHub calls when bound to a non-loopback `--host`; off by default), for Web Push `AWM_PUSH=off` (same as `--no-push`), `AWM_VAPID_PUBLIC_KEY` + `AWM_VAPID_PRIVATE_KEY` (else the generated `vapid.json` in `AWM_HOME`, or `AWM_VAPID_FILE`) and `AWM_VAPID_SUBJECT` (default `mailto:awm@localhost`), for email `AWM_SMTP_URL` (`smtp://` / `smtps://user:pass@host:port`; unset = mail off) and `AWM_MAIL_FROM` (default `AWM <awm@localhost>`; see "Email"), for cost figures `AWM_MODEL_PRICES` (a JSON object of model-id prefix -> `{"input", "output", "cacheRead"?}` in USD per 1M tokens, e.g. `{"claude-sonnet-4": {"input": 3, "output": 15}}`, merged over the built-in prices; see docs/CONTRACT.md "Subtask effort"), for HTTPS `AWM_TLS_CERT` + `AWM_TLS_KEY` (same as `--tls-cert` / `--tls-key`; PEM certificate chain and private key; see "HTTPS, Web Push and offline mode") and `AWM_ALLOWED_HOSTS` (comma-separated host names a reverse proxy serves the board under, added to the Host / Origin allowlist), for authentication `AWM_TOKEN` (the API token; also read by `awm task` / `awm status` and the plugin), `AWM_METRICS_TOKEN` (bearer token that may scrape `GET /metrics` only, see "Security notes"), `AWM_AUTH=off` (same as `--no-auth`), `AWM_TOKEN_LOOPBACK=1` (require the token from loopback clients too, e.g. behind a local reverse proxy or tunnel), `AWM_TRUST_PROXY` (comma-separated proxy addresses, CIDRs or `subnet`: their `X-Forwarded-For` / `X-Forwarded-Proto` are believed, unset = trust nobody), `AWM_LOCAL_PEERS` (comma-separated client addresses, CIDRs or `gateway`: count as local like loopback; see docs/CONTRACT.md#reverse-proxy), for devices behind a reverse proxy's `forward_auth` `AWM_DEVICE_PORTAL` (the board's host name for devices, e.g. `awm.home`; default the request's `Host`), `AWM_DEVICE_DOMAINS` (comma-separated parent domains of the service hosts, default `home`) and `AWM_DEVICE_ADMIN_IPS` (comma-separated addresses / CIDRs that may approve devices while `AWM_AUTH=off`, loopback always; unset = anyone who can open the board; with auth on only admin users may; see docs/CONTRACT.md "Devices and forward-auth") and `AWM_HOME` (data directory: the `token` file, the VAPID keys, `backups/`, logs and the hook state; default `~/.awm`, `/data` in the image), and for the `task` / `status` commands `AWM_URL`, `AWM_PROJECT`, `AWM_AGENT_ID`. Command-line options take precedence over env vars.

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

To get a global `awm` command, build the binary (`node scripts/cargo.mjs build --release -p awm-cli`) and put `target/release/awm` on your `PATH` (or call it by its full path); from the AWM root `pnpm awm <command>` works without that.

From the AWM root, `pnpm awm <command>` is a shortcut for `node scripts/cargo.mjs run --release -p awm-cli -- <command>`.

## Workers (awm worker)

`awm worker` runs Claude Code headless on tasks a human approved. The flow: you give a task the marker label (`ready-for-agent` by default) on the board -> the worker claims it -> a fresh git worktree on branch `awm/<task key or id>` (`-<n>` is appended from the task's second run; under `<root>/.claude/worktrees/awm-worker-<taskId>`, branched from `origin/<base>`) -> `--setup` -> `claude -p` (stream-json, with the AWM plugin in worker mode) -> the agent's gates (tests, handoff) -> push -> pull request (`gh pr create`, or none with `--pr none`) -> the task is **In review**. A human reviews and merges; the worker never merges and never deploys (`gh pr merge` and `node scripts/deploy.mjs` are denied by default).

**Send back** a task from review with a comment and the next run continues the reviewed branch: it starts from `origin/<branch>` (your own pushes included), reads the comment on the board and pushes to the same branch and pull request. If you closed the pull request, it opens a new one from that branch; if you merged it or deleted the branch, it starts a new branch from `origin/<base>`. A run that was interrupted, stopped or hit a usage limit is continued the same way when its branch was pushed (the worker pushes what such a run left, see "Unfinished work" below); a retry after a failed attempt starts fresh unless an earlier run was reviewed or its work was kept on this machine. Write change requests on the board: the agent is told to ignore pull request comments that are not the repository owner's. In worktree mode, do not keep the branch checked out in another worktree of the worker's repository: git then refuses the checkout and the run fails.

The worker finds the board with `--url` or `AWM_URL` (else `http://127.0.0.1:4000`); it does not read `AWM_MCP_URL`. The `env` of Claude Code's settings (`~/.claude/settings.json`, the project's `.claude/settings.json`) beats what the worker gives the session, so the worker refuses to start when `AWM_MCP_URL` or `AWM_URL` there names another board.

Requirements: the marker label exists in the project, `claude` (logged in) and the AWM plugin (`awm@awm`, or `--plugin-dir <repo>/plugin`) are installed, the root is a git checkout with an `origin` remote, and for pull requests `gh auth login` was done. The worker checks all of this first and exits with code 2 and a message otherwise; `--dry-run` runs the checks, lists the candidate tasks and writes nothing. The project's review gate is not needed: the server holds a worker's tasks at In review and refuses its `done` either way, while other agents follow the project setting. An AWM server from before this rule needs the gate (the worker says so and exits with code 2).

```bash
pnpm awm worker --project AgentWorkingManager --root . --concurrency 2 \
  --setup "pnpm install --frozen-lockfile && pnpm --filter @awm/shared build"
pnpm awm worker --once --pr none --model haiku      # one task, no PR, exit 0 when it reached in_review
```

Settings come from the flags, then the `worker` key of `.claude/awm.json` (same names in camelCase: `{"worker": {"concurrency": 2, "model": "sonnet", "setup": "pnpm install --frozen-lockfile && pnpm --filter @awm/shared build"}}`), then the defaults. For this repo use that `setup` line, since a fresh worktree has no `node_modules` and `@awm/shared` must be built first.

| Flag | Meaning (default) |
|---|---|
| `--project <name\|id>` | project (else the top-level `project` of `.claude/awm.json`, else `AWM_PROJECT`, else by `--root`) |
| `--url <url>` | AWM server URL (else `AWM_URL`, else `http://127.0.0.1:4000`, port from `AWM_PORT`) |
| `--token <token>` | API token of a server that requires one (else `AWM_TOKEN`, else `~/.awm/token`) |
| `--label <name>` | marker label (`ready-for-agent`) |
| `--root <dir>` | repository the worktrees branch from (current directory) |
| `--base <branch>` | base branch on origin (`main`) |
| `--concurrency <n>` | parallel slots 1-8 (1); each slot is its own agent `worker-<host>-<n>` |
| `--model <model>` | Claude model of the run, i.e. of the orchestrating session; each subtask runs on its own model; a subtask whose model differs from the session's always runs on that model (through a subagent), also a small one |
| `--permission-mode <mode>` | `auto` (default), `acceptEdits`, `default`, `plan`, `dontAsk`, `bypassPermissions` |
| `--allowed-tools <list>` / `--disallowed-tools <list>` | comma lists for `--allowedTools` (none) / `--disallowedTools` (`Bash(gh pr merge:*)`, `Bash(node scripts/deploy.mjs:*)`); a list you set replaces these defaults, so repeat them |
| `--max-turns <n>` / `--max-budget-usd <usd>` | limits (200 turns per session / no budget per run); the budget covers the whole run: a resumed session gets what is left, and a run with nothing left ends `failed` instead of being resumed |
| `--max-attempts <n>` | failed attempts before escalation (3) |
| `--step-timeout <min>` / `--run-timeout <min>` | minutes without progress (a subtask status update or a commit) / minutes of work per run (30 / 90); time spent waiting for an answer or paused does not count |
| `--question-timeout <min>` | minutes a run waits for your answer before it gives the task back (60) |
| `--poll <sec>` | seconds between polls (30) |
| `--pr <github\|none>` | open a pull request with `gh` (`github`) or only push the branch |
| `--setup <cmd>` | shell command run in each new worktree before the agent |
| `--plugin-dir`, `--claude-bin`, `--gh-bin` | plugin directory (the installed `awm@awm` plugin), `claude` (`claude`) and `gh` (`gh`) binaries |
| `--sandbox <none\|docker>` | where the Claude run and `--setup` execute: on the host (`none`) or in a container (`docker`, see "Sandbox (docker)"). Config `sandbox`, env `AWM_WORKER_SANDBOX` (`none`) |
| `--sandbox-image <ref>` | image of the docker sandbox. Config `sandboxImage`, env `AWM_WORKER_SANDBOX_IMAGE` (`awm-worker:local`) |
| `--sandbox-network <name>` | docker network of the sandbox; unset = the default bridge (no egress limit). Config `sandboxNetwork`, env `AWM_WORKER_SANDBOX_NETWORK` |
| `--sandbox-proxy <url>` | HTTP(S) proxy the sandbox uses (`HTTP_PROXY` / `HTTPS_PROXY`). Config `sandboxProxy`, env `AWM_WORKER_SANDBOX_PROXY` |
| `--docker-bin <bin>` | docker CLI binary (`docker`). Config `dockerBin`; no env var |
| `--once`, `--dry-run`, `--set-review-gate` | one task and exit, checks only, turn the project's review gate on for every agent (not needed by the worker) |

Permissions: the headless run uses Claude Code **auto mode** (`--permission-mode auto`, a classifier approves or blocks each action) by default. There is no tool allowlist by default; `--allowed-tools` narrows what may run without a prompt, and `--disallowed-tools` always wins. If your `claude` or model does not support `auto`, use `--permission-mode acceptEdits` (file edits only, other tools need an allowlist).

Timeouts, retries and limits: a run that exceeds the step or run timeout, crashes or ends without a hand-off counts as a failed attempt; the task goes back to `todo` and is retried (a failure note is on the task). After `--max-attempts` failed attempts the task is **escalated**: set to `blocked` with the last worktree kept for debugging. When the agent asks a question (`ask_human`) the run waits and is resumed (`--resume`) with your answer. Without an answer within `--question-timeout` minutes it gives the task back (run outcome `interrupted`, not counted as an attempt) and the slot takes other work; the question stays open, tasks with an open question are skipped, and once you answer, the next run continues the pushed branch. A Claude usage limit is not counted as an attempt either: no slot takes a task until the reset time (30 minutes when Claude gives none), and Pause and Stop still work meanwhile.

**Unfinished work.** When a run ends `stopped`, `interrupted` (Ctrl+C, a service stop, an unanswered question) or `usage_limit`, the worker commits what the session left uncommitted (`wip: unfinished work of an awm worker run [awm:<taskId>]`), pushes the task's branch and only then removes the worktree. The task note says what was pushed, and the next run is told to check those commits first. It never force-pushes, never pushes to the base branch and opens no pull request (a pull request that is already open shows the commit); git hooks and commit signing are off for this commit and push. New files are included unless `.gitignore` covers them, so ignore what `--setup` generates. Nothing is pushed when a changed file or an unpushed commit has a name that usually holds credentials (`.env`, `*.pem`, `*.key`, `credentials.json`, `.npmrc`, ...; `.env.example` is fine), or when an added line in the changes looks like it holds a credential; the note names the files, never the values. This check is strict and also stops on harmless code such as `token: value`. Commit messages are checked too, and what cannot be checked (a binary file, a change over 1 MB) is not pushed either. In these cases, or when the commit or push fails (no git author, no network, more than 30 seconds), the worktree is moved to `<root>/.claude/worktrees/awm-kept-<taskId>-<runId>` and the note names it. The next run of the task on the same machine and root continues in that directory, uncommitted files included, and is told to check the steps that are already started. The directory is removed when a run there ends in review or its work is pushed; until then it stays, also after a failed run. Another machine does not have it: a run there starts without that work and is told that steps marked done may be missing. After such a run the directory is out of date, and no run uses or deletes it: take what you need, then remove it with `git worktree remove --force <path>`. In docker mode no run continues in a kept clone, because the host runs no git in a clone that a container had: remove it with `rm -rf`. Other `failed` and `timeout` runs are not saved.

Control from the board: on the Agents page, **Pause** parks a worker slot after its current step (the run is resumed later), **Stop** ends the run and the slot. SIGTERM / SIGINT (Ctrl+C) stop the child and requeue the task (run outcome `interrupted`, task back to `todo`); a second signal exits at once, without saving unfinished work. With systemd keep `TimeoutStopSec` at 90 seconds or more: the session gets up to 30 seconds to end and the save another 30. Stream logs of every run are in `~/.awm/worker/logs/<taskId>-<attempt>.jsonl` (`$AWM_HOME/worker/logs`).

**As a systemd user service.** To keep one slot running while you are logged in, give the worker its own clone and an installed `awm` binary, and save this as `~/.config/systemd/user/awm-worker.service` (adjust the paths, project and board address):

```ini
[Unit]
Description=awm worker (one slot)
StartLimitIntervalSec=0

[Service]
Type=exec
WorkingDirectory=%h/awm-worker/<repo>
ExecStart=%h/.local/bin/awm worker --project <project> --root %h/awm-worker/<repo> --concurrency 1 --max-budget-usd 5
Environment=AWM_URL=http://<board>:4000
# claude, gh, node, pnpm, cargo and docker must be found here: a service does not read your shell profile.
Environment=PATH=%h/.cargo/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin
# SIGTERM goes to the worker only: it ends the session, saves unfinished work and gives the task back.
KillMode=mixed
TimeoutStopSec=90
Restart=on-failure
RestartSec=60
MemoryMax=12G
CPUQuota=800%

[Install]
WantedBy=default.target
```

`systemctl --user daemon-reload`, then `systemctl --user enable --now awm-worker`; the log is `journalctl --user -u awm-worker -f`. The service tries again every minute while the board is unreachable. `--max-budget-usd` limits one run, there is no daily limit. When the board needs a token, put `AWM_TOKEN=...` in a file with mode 600 and name it with `EnvironmentFile=`, not in the unit.

To update an installed worker after a board deploy or a protocol bump, take five steps in this order: stop the worker; run `git pull` in the worker's clone; build `awm` with `node scripts/cargo.mjs build --release -p awm-cli`; replace the installed binary with the build output, `target/release/awm`; then start the worker again.

**Security.** With the default `--sandbox none` the worker runs commands chosen by a model on your machine, with your user's files, network and credentials (git, `gh`, SSH keys). The git worktree isolates branches only, not the host: it is not a sandbox. `--sandbox docker` runs the Claude session and `--setup` in a disposable container instead (see "Sandbox (docker)"; it is not a full isolation either). Only label tasks you wrote or read yourself (task text is the prompt), keep `bypassPermissions` for a disposable VM or container, and prefer a dedicated low-privilege checkout and token. Review every pull request before merging; the worker cannot merge for you.

**Environment.** With `--sandbox none` too, the session and `--setup` get an allowlist of the worker's variables, not all of them (`crates/awm-cli/src/commands/worker/child_env.rs`): the user, shell and locale, the login keyring, git, `gh`, node, cargo, docker, proxy and certificate settings and `GH_TOKEN` / `GITHUB_TOKEN`. Only the session also gets `CLAUDE_CONFIG_DIR`, the Claude credentials (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`) and the board variables the worker sets. Everything else stays with the worker. To give the session one more variable, put it in `env` of Claude Code's settings; for `--setup`, set it in the command (`. ~/.config/my.env && pnpm install`, so that a secret is not in the command itself).

**Secrets on the board.** Run errors and task notes are masked before they are sent: the credentials the worker knows, and text that looks like one (tokens, `password=...`, a user in a URL). The stream logs on the worker's machine are not masked.

### Sandbox (docker)

`--sandbox docker` runs the headless Claude session and the `--setup` command inside a container, so the commands the model chooses do not run with your host's files and SSH keys. The rest of the flow is unchanged: preflight, the board API and heartbeats, `git fetch`, the push check, the stream logs and the watchdog stay on the host (the agent's own push and `gh pr create` run in the container).

In docker mode the task checkout is **not a git worktree** but a `git clone --shared --no-checkout` of the repository (made by the worker on the host, at the same path `<root>/.claude/worktrees/awm-worker-<taskId>`), with origin set to the repository's origin and the branch checked out from `origin/<base>` (or from `origin/<branch>` when the run continues an earlier one). The clone borrows its objects from the repository's object database, `<git common dir>/objects` (git alternates; `<root>/.git/objects` for a normal checkout), which is mounted **read-only**. The container owns the clone's `.git` completely and has no write access to the host repository, so hooks or config it writes can never run on the host. The host does not run git in the clone after a container touched it: the "pushed?" check asks origin from `<root>`, the "commits ahead" check runs in a throwaway container (`--network none`, no secrets), the git commands that save unfinished work run in containers like the `--setup` one (network and `GH_TOKEN` for the push; they need a git author in the clone or the container's `HOME`, else the clone is kept), and cleanup is `rm -rf`.

| Moves into the container | Stays on the host |
|---|---|
| `claude -p` (the run and `--resume`) | preflight, board API, heartbeats, runs and phases |
| `--setup` (install scripts, native builds) | `git fetch` and the clone / `rm -rf` of the checkout |
| the clone, bind-mounted at the same absolute path (read-write); the agent's push and `gh pr create` | the post-session `remoteHasBranch` check (from `<root>`) |
| the repository's `objects` dir (`<git common dir>/objects`, read-only, for the clone's alternates) | stream logs (`~/.awm/worker/logs`), the watchdog, Pause / Stop |
| a per-task `HOME` under `$AWM_HOME/worker/sandbox/<taskId>/home` | your host `~/.claude`, `~/.gitconfig`, `~/.ssh` (not mounted) |
| the AWM plugin directory (read-only, session only) | `--gh-bin` (only for `gh auth token` on the host; the container uses the image's `gh`, and its `claude`: `--claude-bin` is ignored) |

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
- The board: the session variables the worker sets (`AWM_AGENT_ID`, `AWM_PROJECT_ID`, `AWM_AGENT_NAME`, `AWM_URL`, `AWM_MCP_URL`, `AWM_WORKER_RUN`, `AWM_TASK_ID`), `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0` (a delegated step longer than 10 minutes is not cut off) and the board's `AWM_TOKEN` when there is one. Other `AWM_*` variables of the host are not passed.

**Network.** The default is the Docker bridge (`--sandbox-network` unset): the container can reach any host, so only the filesystem and the credential exposure are limited. To limit egress, use an internal network and an allowlisting proxy shipped in `deploy/`. Docker has no per-domain egress rules, so the proxy does the filtering:

```bash
docker compose -f deploy/docker-compose.worker-sandbox.yml up -d    # internal network awm-sandbox + proxy awm-worker-egress:8888
awm worker --sandbox docker --sandbox-network awm-sandbox --sandbox-proxy http://awm-worker-egress:8888
```

The allowlist is `deploy/worker-egress-allow.txt` (GitHub, the Claude API, `registry.npmjs.org`; restart `egress` after an edit). Add the board's LAN address there (`^192\.168\.1\.22$`, for example). Board URL caveats:

- On the default bridge a `localhost` / `127.0.0.1` board URL is rewritten to `host.docker.internal`, which the board's Host guard rejects (403 "Forbidden host") unless the board is started with `AWM_ALLOWED_HOSTS=host.docker.internal`. The board must also listen beyond loopback (`awm serve --host 0.0.0.0`, with `AWM_TOKEN` set), since the container reaches the host through the docker gateway.
- The internal network has no route to the host, so with `--sandbox-network` the board must be reached at its LAN address: pass `--url http://<lan-ip>:<port>` to the worker (so `AWM_URL` / `AWM_MCP_URL` in the container carry it), and allow that host in the allowlist. The proxy tunnels (`CONNECT`) only to ports 443 and 4000, so a board on another port needs `ConnectPort <port>` added in `deploy/worker-egress-tinyproxy.conf` and a rebuild of the egress image (the hooks and the MCP client use `NODE_USE_ENV_PROXY=1`, which tunnels plain-http URLs with `CONNECT`). `NO_PROXY` in the container is `localhost,127.0.0.1` only, so a board at a LAN address always goes through the proxy.
- `--root` may be the main checkout or a linked git worktree: the worker resolves the object database with `git rev-parse --git-common-dir` and mounts `<common dir>/objects` read-only. The preflight fails early when `--root` is not a git repository with an object database.

**Verified (AWM-502, with the earlier Node worker; not repeated with the Rust one).** On a real Docker daemon, with a stub `claude` (no Claude credential was available): both images build; one task per `--pr none` / `--pr github` ran end to end (shared clone with read-only alternates, HTTPS push through `gh auth git-credential`, `gh pr create`, the `ahead` container, `--resume` with the per-task HOME, cleanup, task in `in_review`). With `--sandbox-network` and `--sandbox-proxy`, from the container on an internal network: `git ls-remote` and push, `gh api user`, `api.anthropic.com` and `registry.npmjs.org` pass; `example.com` and look-alike hosts (`github.com.example.com`) are refused (403), direct egress fails (no DNS), comment and blank lines in the allowlist are ignored, and the board at its LAN address answers through the proxy (the stub's `curl` with lowercase `http_proxy`, and `node` fetch of `/api/health` and `/mcp`). **Not verified:** the real `claude -p` inside the container (model calls, the plugin's hooks and MCP session under a real Claude Code run); no Claude credential was available.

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

A machine that only runs Claude Code with the plugin needs no Node.js. It needs `curl`, and `sha256sum` or `shasum`: the hooks, skill commands and statusline run in a small native client that the first session downloads ([docs/INSTALL-NATIVE.md](docs/INSTALL-NATIVE.md#plugin-client)). Notes for updates:

- After a plugin update, start a new session or `/clear`. With only `/reload-plugins` the hooks stay off until the next session start has downloaded the client.
- Repos set up with `awm init` before plugin 0.162: run `awm init` again. It replaces the old `node` hook and statusline entries, whose scripts are gone; without it those hooks fail.
- `awm init --hooks` needs an `awm` binary and a plugin checkout from the same time: a binary older than plugin 0.160 refuses the new `hooks.json`, and a new `awm` refuses an old checkout.
- A statusline without hooks (`awm init --statusline` only) shows nothing until a plugin session or `sh <plugin>/client/awm.sh install` has downloaded the client.
- A Bash permission rule for `node .../awm-*.mjs` no longer matches: allow `sh .../client/awm.sh` instead.

What the hooks do:

- **SessionStart**: sends a heartbeat for the session's agent (if it has one), then injects the project notes (first ≤1,500 chars) and the project's open tasks (matched by folder name / `rootPath`; orphaned ones and ones waiting on your answer, `[needs input: N]`, are marked), the project's task template names (when it has any), its Definition of Done items with ids (when it has one), a "Review gate" line and the tasks in review (when the project has the gate), a short protocol reminder and, on resume, the task you were working on and an inbox line when the agent has unread messages; a one-line warning if the server is down, a `AWM plugin vX (protocol N); server vY (protocol M).` line and a warning if the server and the plugin speak different protocol versions (`GET /api/meta`); with equal protocols, a warning with the update command when the running plugin is older than the latest release (`latestPluginVersion` from the same answer).
- **PostToolUse (AWM tools)**: remembers the session's `agentId`, project and current task in `~/.awm/sessions/<session_id>.json`.
- **PostToolUse (TodoWrite / TaskCreate / TaskUpdate)**: mirrors Claude's own task list onto the current task's subtasks (`PUT /api/tasks/:id/subtasks/sync`, attributed via `x-awm-agent-id`).
- **PreToolUse (Bash `git commit`)**: reminds Claude (once per session) to update the current task's subtasks before committing; never blocks or changes permissions.
- **PostToolUse (Bash `git commit`)**: links the new commit (full SHA + changed files from `git show --name-only`) to the task named by an `[awm:<taskId>]` marker in the message, else the session's current task (`POST /api/tasks/:id/links` with the session's agent), so agents need no `add_links` call for their own commits; best effort, silent on failure.
- **UserPromptSubmit**: on every prompt, a heartbeat, the inbox and the current task; registers the agent if the session has none, and adds one line of context (current task, step in progress; the agent identity only on the first prompt, after a compaction and when the task or step changed).
- **PreToolUse (every tool)**: the pause gate; while a human has paused the agent or asked it to stop on the board, every tool except the AWM MCP tools is denied.
- **PreToolUse (Bash `git push`, `gh pr create`, `gh pr merge`)**: the push gate; checks the current task (open subtasks, Definition of Done, tests, second-model review, per the project's gates) and warns or blocks.
- **PostToolUse (Bash test commands)**: parses the test runner's summary and adds a note with the counts to the current subtask or task.
- **SubagentStart / SubagentStop** (and `PreToolUse` on `Agent` / `Task` / `SubagentHandback`): registers a delegated subagent with its role or gives it a subtask, and records its final report on that subtask.
- **Notification**: a desktop toast when an open question for the human is waiting.
- **Stop**: sends a heartbeat for the session's agent (keeps it from being marked stale); if every subtask of the current `in_progress` task is done, asks once per task for the handoff (`update_task` `done` + `summary {changed, files, remaining}`, or `add_subtasks` for remaining work); otherwise, if the current task is `in_progress`, has no open questions and no activity for 10 min (server-written `task.orphaned` and human `question.answered` rows do not count), asks Claude once (at most every 30 min) to record progress before stopping; when the agent has unread AWM messages, asks it once per newest unread message to call `read_messages` (both in one reminder when both apply).
- **Stop (version check)**: after `update_task` finishes a task, the next Stop compares the running plugin, the installed plugin (`installed_plugins.json`) and the server (`/api/meta`) and, once per distinct change, asks Claude to run `/awm:awm-update`.
- **PreCompact**: appends a note with the latest todo snapshot to the current task before the context is compacted.

Skills: `/awm:awm-start` (register, show open tasks, pick one and start its first open subtask), `/awm:awm-plan` (turn a description into a task with a 3–12 step subtask plan and begin) and `/awm:awm-ship` (finish a branch: gates, PR, the `merge-deploy` lease, reserved-number re-check, merge, deploy, cleanup) and `/awm:awm-update` (after a finished task: compare the running and installed plugin with the server and the project's CLAUDE.md block, say what to update, refresh usage). `/awm:awm-handoff` (draft and file the handoff summary from git), `/awm:awm-review` (review the task's diff and file findings as subtasks), `/awm:awm-resume` (rebuild a task's context), `/awm:awm-cleanup` (check stale, obsolete and duplicate tasks against the code, then close them after your approval), `/awm:awm-ask` (ask the human on the board and wait, with a desktop toast), `/awm:awm-delegate` (give a subagent its own task or subtask and a role, then read its handoff) and `/awm:awm-orchestrate` (run a milestone, an epic's children or a task list through parallel `awm:orchestrator` subagents in worktrees, with a shared brief, a merge + deploy lock and slot refills). The `/awm:monitor` pane shows the task, the session and the subagents live (see "Monitor pane" in the plugin README). Optional: a statusline segment (`awm init --statusline`) and per-repo settings in `.claude/awm.json`. Hooks never block a session on errors; set `AWM_DEBUG=1` to see why something was skipped. Details: [plugin/README.md](plugin/README.md).

### Second machine (LAN client)

Use the board of another machine (Linux, macOS or Windows) from Claude Code, in five steps. This only collects the steps that are described in detail elsewhere ("View from your phone (LAN)", "Docker", "Security notes").

1. **Board host.** Reach the board on its LAN address: `awm serve --host 0.0.0.0`, or the Docker setup with the port published and `AWM_ALLOWED_HOSTS=<lan-ip>` (see "Docker (zero-downtime updates)"). Check from the client: `curl http://<lan-ip>:4000/api/health` answers `{"status":"ok","name":"awm",...}` without a token.
2. **Token.** A non-loopback bind needs the API token: copy the content of `~/.awm/token` from the board host (or create a named user on the Users page and use its token). Send it privately: over plain HTTP it travels in clear text, so use a trusted LAN or a TLS proxy.
3. **Client environment.** Set both in the environment Claude Code starts in (a profile file or the system settings; a running Claude Code does not see a change): `AWM_MCP_URL=http://<lan-ip>:4000/mcp` and `AWM_TOKEN=<token>`. The hooks, statusline and skill commands follow `AWM_MCP_URL`.
4. **Plugin.** Clone this repository on the client, then `claude plugin marketplace add <path>` and `claude plugin install awm@awm` (see "Claude Code plugin"). Start a new Claude Code session; `/mcp` must show `plugin:awm:awm` as connected.
5. **Project.** The board finds the project by the repository's `origin` remote, so a clone in a differently named folder joins the same project.

If something fails, see the table below and the plugin README "Troubleshooting".

| Symptom | Cause and fix |
|---|---|
| `curl .../api/health` times out or is refused | The board is bound to loopback only, or a firewall blocks port 4000: bind `0.0.0.0` / publish the port and open it. |
| 400 or 403 with a host name in the URL | The Host check (DNS-rebinding guard) accepts IPs; add the name to `AWM_ALLOWED_HOSTS` on the board host or use the IP. |
| 401, or `/mcp` shows "needs authentication" | `AWM_TOKEN` is missing or wrong in the environment Claude Code started in. Do not use the OAuth "Authenticate" button: AWM has no OAuth. Fix the variable, restart Claude Code. |
| "AWM server not reachable" at session start | `AWM_MCP_URL` is unset (the plugin then uses `127.0.0.1:4000`) or wrong, or was set after Claude Code started. |
| Protocol mismatch line / `protocolNotice` | The plugin and the board differ: update the plugin (`/plugin`, then `/reload-plugins`) or redeploy the board. |
| Tasks of another project, or a new empty project | The clone has no `origin` remote or a different one than the project's repository. |

### Manual setup with `awm init`

The manual alternative to the plugin writes a project-scoped `.mcp.json` and a protocol block into the project's `CLAUDE.md`, the repository settings file `.claude/awm.json`, and optionally the plugin's hooks and statusline segment (no skills):

1. Start AWM (`pnpm serve`). **The server must be running before you start Claude Code in the target project**, otherwise the MCP connection fails at startup.
2. Wire the project up:

   ```bash
   <path-to-awm>/target/release/awm init /path/to/repo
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

   - a block in `CLAUDE.md` between `<!-- awm:start protocol=<n> -->` and `<!-- awm:end -->` (created, appended, or replaced in place) containing the agent protocol below. The marker records the [protocol version](#protocol-versions) the block implements; older blocks (including the unversioned `<!-- awm:start -->`) are upgraded in place.

   - with `--hooks`: AWM entries in `.claude/settings.local.json` (merged; other settings and hooks are kept), e.g.

     ```json
     { "hooks": { "PreToolUse": [ { "matcher": "Bash|PowerShell", "hooks": [ { "type": "command", "onFailure": "continue", "timeout": 10,
         "command": "set a \\'; exec sh \"C:/path/AgentWorkingManager/plugin/client/awm.sh\" push-gate --awm-source=init ; #'; powershell -NoProfile -ExecutionPolicy Bypass -File \"C:/path/AgentWorkingManager/plugin/client/awm.ps1\" push-gate --awm-source=init ; exit $LASTEXITCODE" } ] } ] } }
     ```

     They are generated from `plugin/hooks/hooks.json` and run from this checkout through `plugin/client/awm.sh` (the native client that `plugin/client/manifest.txt` pins); the `--awm-source=init` argument marks them as AWM's (re-runs replace them, `--hooks none` / `--remove` delete them). A non-default `--url` adds `--awm-url=<origin>` for the hooks' REST calls. The file is machine-specific (absolute paths): keep it out of git (init warns when `.gitignore` does not mention it). Using both the plugin and init hooks is safe: duplicate runs of the same hook are deduplicated (`AWM_DEDUPE_MS`, see [plugin/README.md](plugin/README.md#installed-via-awm-init---hooks)). New hooks load in a new Claude Code session.

   - with `--statusline`: a project-local `statusLine` entry in `.claude/settings.local.json` that runs the plugin's native client (`client/awm.sh awm-status`) from this checkout (`AWM ▸ <task> · 3/7 · ?1 · stale in 12 min`, empty when the server is down). It overrides a statusLine in `.claude/settings.json` or `~/.claude/settings.json`; a statusLine that is not AWM's (no `--awm-source=init` marker) is never replaced, init warns instead. `--statusline none`, `--remove` delete it, `--check` reports it. See [plugin/README.md](plugin/README.md#statusline).

   - `.claude/awm.json`, unless `--no-repo-settings` is given: the per-repository settings of the plugin (`autoClaim`, hook switches, `staleReminderMin`, `defaults.template` / `defaults.milestone`, optional `project`), created with the defaults when missing and never overwritten; commit it to share the settings. `--remove` deletes it only when it has the default values in the default key order (whitespace and a leading BOM do not matter); `--check` reports whether it is absent, valid or invalid (informational). See [plugin/README.md](plugin/README.md#repo-settings-claudeawmjson).

   - with `--git-hook` (on its own: nothing else is written): a `post-commit` hook in the repository's hooks directory (`git rev-parse --git-path hooks`, so linked worktrees share it and an existing `core.hooksPath` is honoured; `core.hooksPath` is never set). It links commits made outside Claude Code (a terminal, another editor or a git GUI) to their task by running `awm task link-commit`: every `[awm:<taskId>]` / `[AWM-12]` marker of the message, else the task key in the branch name (`feat/AWM-12-login`). The hook is a marker-delimited block (`# >>> awm post-commit >>>` ... `# <<< awm post-commit <<<`) merged into an existing hook, never overwriting it; re-runs replace the block. It calls the `awm` binary that ran `init` (by its absolute path) with the board URL from `--url` (else env `AWM_URL` / `AWM_MCP_URL` at install time; `AWM_URL`, then `AWM_MCP_URL` override it when the hook runs), discards its output and never fails or blocks a commit (2 s timeout; nothing happens when the board is down). A token comes from `AWM_TOKEN` or `~/.awm/token`. Inside Claude Code the plugin links the same commits too; duplicates are ignored. `--git-hook --remove` removes only the block (and the file when nothing else is left). A plain `--remove` (without `--git-hook`) leaves the hook alone.

   - with `--token-env` / `--token`: `"headers": { "Authorization": "Bearer ${AWM_TOKEN}" }` (or the literal token) on `mcpServers.awm`, for a server that requires a token (see "Security notes"); later runs keep it unless `--no-token` is given.

3. Start Claude Code in that project and approve the project-scoped `awm` MCP server when prompted.

Manual alternative (no files written to the repo):

```bash
claude mcp add --transport http awm http://localhost:4000/mcp
```

(For a remote server that requires a token add `--header "Authorization: Bearer $AWM_TOKEN"`.)

### Agent protocol (what the CLAUDE.md block tells the agent)

The short form has eight rules; the MCP instructions, the CLAUDE.md block and the plugin's SessionStart text all carry it, and the MCP resource `awm://guide` holds every detail (pause and stop, leases and `reserve_number`, Markdown and `attach_document`, decisions and project notes, statuses, review gate, follow-ups, comments, WIP limit, roles).

1. Identity: reuse the `agentId` the plugin registered, otherwise `register_agent` (`name` unique to the session, `project` = repository name, `rootPath`, `repoUrl`, `protocolVersion`); pass an `agentCredential` as `agentId` and never share it; follow `projectNotes` and `decisions`.
2. Heartbeat: pass `agentId` to every call; ~15 min without one marks you stale and your tasks `orphaned`.
3. Claim or create: `claim_task` the highest-priority ready task, or `create_task` with a `subtasks` plan; read `summary`, `recentHandoffs`, `dependencyHandoffs` and `recall` first. An `AWM-Delegate:` line limits you to that task or subtask.
4. Subtasks: `in_progress` right before, `done` right after; external blockers: `blocked` plus `add_note`.
5. Human questions: `ask_human`, then `wait_for_answer`; never `blocked` for questions. With `options` always give `recommended` and `ifNoAnswer`; set `kind: decision` or `info` (only these proceed while the owner is away), `approval` for sign-offs. If the result has `proceedWith`, go on with it: do not wait and do not ask again.
6. After each commit: `add_links` with the SHA and key files.
7. Handoff: `update_task` `done` (or `in_review` with the review gate) with `summary {changed, files, remaining}` and `dodConfirmed`; tick verified acceptance criteria; `release_task` with a note when stopping early.
8. Messages: `read_messages` kind `direct` for direct and human messages; broadcasts are informational; `post_message` to announce changes that affect others.

### Protocol versions

The protocol above is **the AWM protocol** (version `AWM_PROTOCOL_VERSION` in `@awm/shared`, also in `/api/health` and `awm --version`). Every copy of it is tagged: the MCP instructions (always current, served by the server), the CLAUDE.md marker `<!-- awm:start protocol=<n> -->`, and the plugin's `PROTOCOL_VERSION`. Agents pass `protocolVersion` to `register_agent`; on a mismatch the result carries a one-line `protocolNotice` for the user, and the plugin's SessionStart hook compares its version with `GET /api/meta`. Nothing is ever rejected over a version mismatch.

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
- Every Bash / PowerShell call now runs more hook processes: `pretool-reminder` + `push-gate` before it and `posttool-links` + `test-result` after it (also after a failed command, `PostToolUseFailure`), each a short client start; most exit at once when the command is not a commit, push, PR or test run.

Rolling out a new protocol: rebuild and restart AWM, update the plugin (`/plugin` → awm → update, then `/reload-plugins` and `/clear`), and refresh repos set up with `awm init` (`awm init --check <repo>` shows whether a repo's block or hooks are outdated; `awm init <repo>` upgrades the block and refreshes installed hooks in place). Details and the bump rule: [docs/CONTRACT.md](docs/CONTRACT.md#protocol-versioning).

## MCP tools

Endpoint: `POST /mcp` (Streamable HTTP, stateless). All tools accept an optional `agentId` (except `register_agent`, `list_projects`) which also refreshes the agent's `last_seen` (it is the agent's heartbeat and un-marks a stale agent).

| Tool | Purpose | Key args |
|---|---|---|
| `register_agent` | Call once per session. Creates the project by name if needed, registers/refreshes the agent; returns `agentId`, `projectId`, `claimableTasks` (ready `todo`/`in_progress` tasks that are unassigned, yours, or held by a stale agent, i.e. `orphaned: true`; yours first, then by priority (p0 first), then board position; each item has `priority` and `labels`), `otherOpenCount` (open tasks held by live others, blocked, or waiting on dependencies), `unreadMessages` (your unread project messages), `liveAgents` (`[{id, name}]` of the other live agents), `recentHandoffs` (the 3 newest task handoffs of the project: title, status, author, `changed`, `remaining`, truncated to 300 chars), `projectNotes` (short form `{text, truncated, version}` of the project notes: the first ≤1,500 chars cut at a line break; `null` when there are none), `decisions` (short form `{text, truncated, count}` of the accepted decisions: one `ADR-<n> <title>: <decision>` line each, newest first; it shares the 1,500 chars with `projectNotes`; `null` when there are none), `templates` (names of the project's task templates, sorted; pass one as `create_task` `template`), `milestones` (names of the project's milestones, sorted; pass one as `list_tasks` / `create_task` `milestone`), `labels` (names of the project's labels, sorted case-insensitively; pass them as `create_task` / `update_task` `labels` or one as `list_tasks` `label`), `definitionOfDone` (`[{id, text}]`: the project's Definition of Done, `[]` when none; confirm verified items with `update_task` `dodConfirmed`), `reviewRequired` (the project's review gate: `true` = finish with `in_review`, never `done`), the server `protocolVersion` and, only on a protocol mismatch, `protocolNotice`. | `name`, `project`, `rootPath?`, `sessionLabel?`, `protocolVersion?` |
| `list_projects` | All projects with task counts per status (archived tasks excluded) and `archivedCount`. | none |
| `recall` | Search the board's memory for earlier work on a topic (decisions, handoffs, documents, notes, tasks, messages): keyword (full-text) search; there is no semantic search (ADR-8), so `mode` is always `fts`. Returns `{mode, hits[]}` with kind, task key / title / status, project, title, snippet, date, and the handoff `changed` / `remaining` or the decision text as `context`. | `query`, `projectId?`, `kinds?`, `limit?` (default 8, max 20) |
| `list_tasks` | Tasks of a project with subtask counts, `blockedBy` (ids of tasks it waits on), `isReady` (all of them done), `orphaned` (its agent was marked stale) and `openQuestions` (questions waiting for the human). Done tasks are hidden unless `status: "done"` or `includeDone: true`; archived tasks unless `includeArchived: true`; `deleted: true` lists only the trash (deleted tasks, newest first); `milestone` (a name, or `"none"`) keeps only the tasks of that milestone; `label` (a name, or `"none"`) only the tasks carrying that label; `priority` (`p0`..`p3`) only tasks of that priority. Items carry `priority` and `labels`. | `projectId`, `status?`, `priority?`, `includeArchived?`, `includeDone?`, `deleted?`, `milestone?`, `sprint?`, `label?`, `role?`, `due?`, `fields?`, `parentId?` |
| `get_task` | One task with subtasks, notes, `noteEntries` (the newest 20, `noteEntriesTotal`) and `documents` (metadata), `summary` (its latest handoff `{changed, files, remaining, agentName, createdAt}` or `null`), linked `files` and `commits` (each subtask carries its own), the last 20 activity entries, `blockedByTasks` (prerequisites), `blocks` (tasks waiting on it), `comments` (the newest 10 task comments, oldest first) with `commentsTotal`, `openQuestions` and `questions` (up to 10 newest, with answers; cancelled ones omitted), `dodCheck` (the Definition-of-Done check recorded when the task was done, or `null`) and `definitionOfDone` (the project's current items). | `taskId` |
| `create_task` | Create a task (assigned to you), optionally with a plan and prerequisites. `template` (a project template name, case-insensitive) appends that template's steps after `subtasks`; `milestone` (a project milestone name, case-insensitive) files the task under that milestone; `priority` (`p0` urgent, `p1` high, `p2` normal (default), `p3` low) sets its priority; `labels` (project label names, case-insensitive) tags it (a template's labels are added); an unknown name fails with the available names. | `projectId`, `title`, `description?`, `status?`, `priority?`, `subtasks?` (titles), `template?`, `milestone?`, `labels?`, `labelIds?` (UI use), `criteria?` (acceptance criteria texts), `blockedBy?` (task ids), `agentId?` |
| `create_tasks` | Create several tasks (up to 200) in one call and one transaction (all or nothing); use it instead of repeated `create_task` for 2+ tasks. Each item takes the `create_task` fields plus an optional `key`; `blockedBy` may name keys of other items of the batch (earlier or later) or existing task ids. Returns `{tasks: [{key?, id, title, status, position, blockedBy, isReady, subtaskIds}]}` in input order. | `projectId`, `tasks` (items: `key?`, `title`, `description?`, `status?`, `priority?`, `subtasks?`, `template?`, `milestone?`, `labels?`, `labelIds?`, `criteria?`, `blockedBy?`), `agentId?` |
| `claim_task` | Atomically take a task before working on it: assigns it to you and sets `in_progress`. Takes over orphaned tasks. Fails (`isError`) if another live agent holds it, if it is `done`, `blocked` or `in_review`, or if it is not ready (a `blockedBy` task is not `done`). Returns the task (with its previous `summary`, if any) plus `dependencyHandoffs` (handoffs of its `blockedBy` tasks) and, when you now hold more `in_progress` tasks than the project's WIP limit, `wipWarning` (a warning only, the claim is never blocked). | `taskId`, `agentId` (required) |
| `release_task` | Give your task back: unassign it, `in_progress` -> `todo`, optional handoff note. Returns `{ taskId, status }`. | `taskId`, `agentId` (required), `note?` |
| `update_task` | Update title, description, status, notes (replaces; the old text stays in the UI history), handoff `summary`, linked `files` / `commits` (replace; `[]` clears; use `add_links` to append), assignee, position. Finish with `status: "done"` + `summary {changed, files, remaining}` (the handoff the next agent reads, its `files` are also linked to the task; `null` clears it); setting `done` without any summary succeeds but the result carries a `hint`. With the project's review gate (`reviewRequired`), agents finish with `status: "in_review"` instead (`done` is an error for them) and a human approves or sends the task back; `in_review` is an error without the gate. `dodConfirmed` (ids of the project's Definition-of-Done items you verified) records the DoD check when the task becomes `done` and replaces the confirmed set on a done task; unconfirmed items never block but add a `dodWarning`; unknown ids, or `dodConfirmed` on a task that is not (becoming) done, are an error. Use `claim_task` to take a task: an agent cannot reassign a task that a live other agent holds, nor set a not-ready task to `in_progress`. `blockedBy` replaces the dependencies (`[]` clears; self, other-project and cyclic dependencies are rejected). Setting `done` leaves open questions open in the owner's inbox; the result names them in `questionsWarning`. `archived: true` archives a done task (an error otherwise), `false` restores it; reopening an archived task unarchives it. `milestone` (a name; `null` removes) moves the task to a milestone. `priority` (`p0`..`p3`) sets the priority; `labels` (names) REPLACES the task's whole label set (`[]` clears; include the ones to keep). | `taskId`, `title?`, `description?`, `status?`, `notes?`, `assignedAgentId?`, `position?`, `blockedBy?`, `summary?`, `files?`, `commits?`, `dodConfirmed?`, `archived?`, `milestone?`, `priority?`, `labels?`, `labelIds?`, `criteriaDone?` |
| `add_subtasks` | Append subtasks to a task's plan. | `taskId`, `titles` |
| `update_subtask` | Update title, status, notes (replaces; the old text stays in the UI history), position, linked `files` / `commits` (replace). A status change on a `todo` task moves the task to `in_progress` (rejected for an agent while the task is not ready); links never change a status. `startNext: true` with `status: "done"` also starts the next `todo` step; `subtaskIds` (max 50, one task) sets one status on several. | `subtaskId` or `subtaskIds`, `title?`, `status?`, `notes?`, `position?`, `files?`, `commits?`, `startNext?` |
| `add_note` | Add one note entry (author + time) to a task (or to a subtask); short progress notes only. | `taskId`, `text`, `subtaskId?` |
| `add_comment` | Add a comment (Markdown, max 20000 chars) to a task's discussion thread. `@name` mentions a user (they get a notification) or an agent (a direct message). Comments are for talking to people; `add_note` stays the progress log. Returns the comment plus `unresolvedMentions` (the `@names` that matched nobody). | `taskId`, `body` |
| `list_comments` | A task's comments, newest first, as `{comments, total}`; deleted ones are placeholders (`deletedAt` set, empty `body`). Page back with `beforeId`. | `taskId`, `limit?`, `beforeId?` |
| `edit_comment` | Replace the body of your own comment (editing another author's fails); new mentions are notified. Returns the comment. | `commentId`, `body` |
| `delete_comment` | Delete your own comment (it stays as a placeholder). Returns `{commentId, deleted: true}`. | `commentId` |
| `attach_document` | Attach long Markdown (spec, plan, report) to a task or subtask as a named document (<= 20000 chars inline; larger files with the plugin command `awm-doc`). The same name stores a new version; identical content returns `unchanged: true`. | `taskId`, `name` (`*.md`), `content`, `subtaskId?` |
| `list_documents` | Document metadata of a task (or one subtask). Returns `{ documents }`. | `taskId`, `subtaskId?` |
| `get_document` | One document with its content (current, or a kept older `version`; 20 previous versions are kept). Long content comes in chunks of 20000 chars (`maxChars` up to 45000): the result has `offset`, `totalChars`, `truncated`, `nextOffset`; call again with `offset: nextOffset` until it is `null` (or download via `GET /api/documents/:id?raw=1`). | `documentId`, `version?`, `offset?`, `maxChars?` |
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
| `ask_human` | Ask the human watching the board a question about a task (shown in the UI with an answer box and optional one-click options). Does not change the task status. Fails if the task is `done` or already has 5 open questions. Returns `{ questionId, taskId, status: "open" }`. While the owner is away a `decision` / `info` question with `recommended` returns `status: "answered"`, `away: true`, `proceedWith` instead; other questions return `away: true` with a `hint`. | `taskId`, `question`, `subtaskId?`, `options?` (up to 6 short choices), `recommended?` (one of `options`), `ifNoAnswer?` (what the agent does meanwhile), `toUser?` (a user name: ask one person), `kind?` (`decision` \| `approval` \| `info` \| `blocker`; shown as a chip), `agentId?` |
| `wait_for_answer` | Waits up to `timeoutSec` (default 45, max 50; larger values are clamped; 0 = just check) for an answer. Returns `{ questionId, taskId, status, answer, timedOut }`: `open` with `timedOut: true`, `answered` with the answer, or `cancelled`, plus `provisional` on a decision taken while the owner was away. Call again to keep waiting. | `questionId`, `timeoutSec?`, `agentId?` |
| `cancel_question` | Withdraw an open question you no longer need answered; `reason` records the decision, who made it and where. | `questionId`, `reason?`, `agentId?` |
| `post_message` | Post a short message to every agent of the project and the UI (omit `toAgentId`) or to one agent. For coordination: what you are changing, what you finished, what you need. Returns `{ id, createdAt }`. | `projectId`, `text` (max 2000), `toAgentId?`, `agentId` (required: the sender) |
| `read_messages` | Your unread messages (broadcasts and ones sent to you; `fromName: null` = the human), oldest first, marked read; the newest `limit` (default 20, max 100) per page, older ones counted in `skipped` and reachable with `cursor` (the previous `nextCursor`); the inbox is marked read when the walk reaches the oldest unread message, or at once with `markRead: "page"` (keeps `nextCursor`) / `"all"` (no `nextCursor`). `since` (ISO) re-reads history without marking. Returns `{ messages, skipped, nextCursor }`. | `agentId` (required), `since?`, `limit?`, `cursor?`, `markRead?` |
| `mark_messages_read` | Marks your unread messages read without returning them: up to `upTo` (a message id) or everything visible now; never moves backwards. Returns `{ marked, unread }`. | `agentId` (required), `upTo?` |
| `sync_subtasks` | Mirror a todo list onto the task's subtasks (match by title, create missing, optionally prune: `prune: true` moves subtasks that are not in `items` to the trash). Status changes follow the normal rules (a `todo` task moves to `in_progress`). | `taskId`, `items` (`[{title, status}]`), `prune?` |
| `add_criteria` | Append acceptance criteria to a task: short, observable conditions that must hold for it to be done (unticked). Returns `{criteria}` (`{id, text, done}`). | `taskId`, `texts`, `agentId?` |
| `update_criterion` | Tick (`done: true`) or untick an acceptance criterion, or edit its `text`. Tick only criteria you verified. `update_task` done / in_review adds `criteriaWarning` while some are unticked. `criterionIds` (max 50, one task, needs `done`) ticks several at once; `update_task` `criteriaDone` ticks them in the finishing call. | `criterionId` or `criterionIds`, `done?`, `text?`, `agentId?` |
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

**Delete project** (Settings, "Danger zone", admins only) removes an empty project for good. It is disabled while the project has tasks (archived ones too), project notes or decisions; tasks in the trash are removed with it. Agents cannot delete projects.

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
- **Definition of done**: an ordered per-project checklist (max 20 items of up to 200 chars, unique case-insensitively), edited only in the project's Settings tab ("Definition of done", `PATCH /api/projects/:id` `definitionOfDone`; unchanged texts keep their item ids and phase; each item has a phase, before or after the merge, picked next to it). When a task becomes `done` it stores a snapshot (`dodCheck`) with the items the agent confirmed via `update_task` `dodConfirmed`; done is never blocked, but unconfirmed items show as an amber `DoD c/t` chip and can be ticked later on the task page. Reopening a task clears its check. `register_agent` / `get_task` return the list and the plugin shows it at session start. See [docs/CONTRACT.md](docs/CONTRACT.md#definition-of-done).
- **Links**: `files` and `commits` on a task and on each subtask: what an agent touched and committed (`add_links` appends, `update_task` / `update_subtask` replace). Paths are normalised (`/` separators, relative to `rootPath` when under it), SHAs lowercased; a handoff's `files` are merged into the task's files. The task page shows them as chips ("Files & commits"; repo blob/commit links with a `repoUrl`, `vscode://` links via `rootPath` otherwise); task lists never carry them. See [docs/CONTRACT.md](docs/CONTRACT.md#links).
- **Task**: title, description, status, notes, position, optional assigned agent, optional prerequisites (`blockedBy`, up to 20 tasks of the same project, no cycles). `isReady` is true when every prerequisite is `done`; agents cannot start a task that is not ready, the UI can (see [docs/CONTRACT.md](docs/CONTRACT.md#dependencies)). In the UI the task page shows the title and description read-only; the **Edit** button at the top opens a form (Save, Cancel / Esc) for both, notes have their own Edit button, a subtask's title and notes are edited in place, and you delete with a confirmation, and reorder tasks (unfiltered list) and subtasks by drag & drop (mouse, touch or keyboard; `POST /api/tasks/:id/move` / `POST /api/subtasks/:id/move`, see [docs/CONTRACT.md](docs/CONTRACT.md#reordering)). The project's Board tab (`/projects/:id`) shows a Kanban board with To do / In progress / Blocked / Done columns (plus In review with the review gate): drag a card to another column to change its status (or within one to reorder; Alt+Arrow keys on a focused card do the same), with the same move endpoint; it honours the search / agent / date filters (moving is off while any is set), and archived tasks appear in Done only with Show archived.
- **Task relations**: non-blocking links between two tasks of one project, shown on both tasks and recorded in both histories (`task.relations_changed`; webhooks get one delivery per change): **relates to** (symmetric) and **duplicate of / duplicated by** (from the duplicate to its original; a task has at most one original, no cycles). Marking a duplicate can close it in the same call (`close: true` sets it to `done`, subject to the review gate). One relation per pair of tasks; at most 50 per task. Unlike `blockedBy`, relations never affect readiness or ordering; a clone copies none. REST `POST /api/tasks/:id/relations`, `DELETE /api/tasks/:id/relations/:otherId`, `GET /api/projects/:id/relations`; MCP `link_tasks` / `unlink_tasks`. See [docs/CONTRACT.md](docs/CONTRACT.md#task-relations).
- **Handoff summary**: the latest structured handoff of a task (`changed`, `files`, `remaining`, author, time), written with `update_task` `summary` (normally together with `status: "done"`). Shown on the task page ("Handoff"; a done task without one gets a `no handoff` badge); earlier handoffs stay in the activity log (`task.handoff`). The next agents get it via `get_task`, `register_agent` `recentHandoffs`, `claim_task` `dependencyHandoffs` and the plugin's session-start follow-ups. See [docs/CONTRACT.md](docs/CONTRACT.md#handoff-summary).
- **Subtask**: title, status, notes, position, linked files/commits (shown under "Details" in its row).
- **Trash (soft delete)**: deleting a task or subtask in the UI (or `sync_subtasks` `prune`) moves it to the trash: it gets `deletedAt` and disappears from every list, count and agent result (agents get `Task not found: <id> (deleted; restore_task to undo)`), but nothing is lost. The List / Board filters show a **Trash n** toggle (also "Open trash" in Settings); there, or on the trashed task's own page (read-only, with an amber banner), **Restore** brings it back exactly as it was (a subtask deleted on its own before its task stays in the trash). Agents can restore with `restore_task` and list the trash with `list_tasks {deleted: true}`, but cannot delete tasks. `awm purge` empties the trash for good (see "CLI reference"); until then deleted rows stay in the database and in backups.

- **Notes history**: when task or subtask notes are replaced or cleared (`update_task` / `update_subtask` `notes`, the UI editor), the previous text is kept as a version (the newest 20 per task and per subtask; `add_note` appends are not versioned, since they never remove text). The "History" button under the task notes (and in a subtask's "Details") lists them newest first with who replaced them, to copy or restore (a restore keeps the current text as a new version). Agents never see the history (`GET /api/tasks/:id/note-versions`, REST only). See [docs/CONTRACT.md](docs/CONTRACT.md#notes-history).
- **Note entries and documents**: every `add_note` (and `release_task` note) is its own entry with author and time, listed read-only under the task notes (`notes` itself is the replaceable scratchpad). Long Markdown (specs, plans, reports) is attached as a versioned document (`attach_document`, `POST /api/tasks/:id/documents`, or the plugin command `awm-doc`); the task page shows how many documents a task has. See [docs/CONTRACT.md](docs/CONTRACT.md#documents).
- **Markdown**: task and subtask notes, task descriptions and project notes / descriptions are stored verbatim and rendered as safe Markdown in the UI (GFM, single newlines kept; no raw HTML or images, links only to http/https/mailto); a Rendered / Raw toggle (remembered in this browser) shows the exact text. Clicking into an editor always shows the raw text.
- **Desktop notifications**: the bell in the sidebar footer turns on browser notifications for agent activity while an AWM tab is open: a question for you (needs input), a task or subtask set to `blocked`, a task `done`, a new agent; optionally orphaned tasks and stale agents. Per-kind toggles, "only when this tab is in the background" (default on) and a short sound are remembered in this browser; changes you make in the UI never notify. Needs `localhost` or HTTPS (a plain-HTTP LAN address cannot show notifications). With **Web Push** turned on in the same dialog, they also arrive while no AWM tab is open (see "HTTPS, Web Push and offline mode"). See [docs/CONTRACT.md](docs/CONTRACT.md#web-push).
- **Watching and notification settings**: signed-in users get a Watch / Watching button on every task (creating a task, answering a question or being asked one watches it automatically). At `/settings/notifications` they choose, per event, whether it covers the tasks they watch or all tasks and which channels deliver it (in-app feed in the Inbox, Web Push, personal webhook, email when the server has SMTP configured, see "Email"); a project's Settings has a Notifications section to override that or mute the project. Without a signed-in user, only the browser settings of the bell apply. See [docs/CONTRACT.md](docs/CONTRACT.md#watchers-and-notifications).
- **Question**: an agent's question to the human about a task (`ask_human`), optionally about one subtask and with up to 6 suggested answers; `open` until answered in the UI (`answered`), withdrawn, or closed because the task became `done` (`cancelled`). A task with `openQuestions > 0` shows **needs input** (its status is unchanged); the Inbox (`/inbox`) lists every open question with an answer box, the Board shows a one-line banner and the task page the question card. See [docs/CONTRACT.md](docs/CONTRACT.md#questions).
- **Message**: a short project-wide (`toAgentId` null) or direct note from an agent (`post_message`) or the human (the project's Notes tab, "Messages"). Agents read their unread ones with `read_messages` (per-agent read cursor; an agent never sees its own messages or direct messages between other agents); `register_agent` reports `unreadMessages`, and the plugin nudges at session start and on Stop. Each post also shows in the activity timeline (`message.posted`). Each project keeps the newest 1000 messages, none older than 14 days (pruned on post). See [docs/CONTRACT.md](docs/CONTRACT.md#messages).
- **Agent**: created by `register_agent`; `last_seen_at` is refreshed on every tool call that passes `agentId` (and by `POST /api/agents/:id/heartbeat`, which the plugin sends at every turn end). An agent shows as live for 2 minutes after that and counts as **stale** after 15 minutes (`AGENT_STALE_AFTER_MS`, configurable with `--stale-after`): other agents may claim the tasks a stale agent holds (see [docs/CONTRACT.md](docs/CONTRACT.md#claiming)). A sweep every 60 s sets `staleAt` on such agents and logs `agent.stale` + `task.orphaned`; their open tasks show as **orphaned** (status and assignee unchanged) until the agent's next call clears the mark (`agent.resumed`) or someone claims or unassigns the task (see [docs/CONTRACT.md](docs/CONTRACT.md#agent-staleness)). With a project's **agent cleanup** turned on (`agentCleanup`, on by default for new projects: 10 idle minutes, and on task done), agents idle for `idleMinutes` with no unfinished task, or whose last open task became `done` are hidden from the agent lists (`removedAt`, `agent.removed`) until they hold an open task again or re-register (`agent.restored`; see [docs/CONTRACT.md](docs/CONTRACT.md#agent-cleanup)).
- **Activity**: every change is logged with the acting agent (`agentId` is `null` for changes made from the UI). Webhook deliveries are the one exception: their state changes are kept in the webhook's delivery log, not in activity.
- **Statuses**: `todo`, `in_progress`, `blocked`, `done`, and `in_review` (only with the project's review gate, or for a task of `awm worker`). Marking a task `done` with open subtasks is allowed (the UI shows a warning); completing all subtasks does not auto-complete the task.

## Backup & restore

The board is the PostgreSQL database in `AWM_DATABASE_URL`; the token, VAPID keys, backups and logs are in `AWM_HOME` (default `~/.awm`, `/data` in the image). Who had `AWM_DB_PATH` elsewhere must move those files from there into `AWM_HOME`.

```bash
pnpm awm backup                         # -> ~/.awm/backups/awm-20261008-143000.dump (the server may keep running)
pnpm awm backup --out /mnt/nas/awm.dump --force
# restore: stop `awm serve` first, then
pnpm awm import ~/.awm/backups/awm-20261008-143000.dump   # asks [y/N]; --yes in scripts
```

- A backup is a `pg_dump -Fc` archive (compressed). It needs the PostgreSQL 17 client tools (`AWM_PG_DUMP` / `AWM_PG_RESTORE` override them; the server image has them). It contains everything on the board (tasks, notes, messages, activity, webhook URLs and secrets) **unencrypted**, so keep backups where only you can read them. The API token is not in the database, so a backup never contains it and a restore keeps the current token.
- `awm import` is a full replace: tasks deleted since the backup come back, everything newer is gone. The safety copy `awm-pre-import-<timestamp>.dump` in the backup directory holds the replaced database, so an import can be undone with another import. Restart `awm serve` afterwards: agents (whose ids may not exist in the restored database) call `register_agent` again; the plugin's hooks fail soft until then.
- **An `awm.db` file from an older AWM.** SQLite was removed (AWM-910). The last release that reads such a board and copies it into PostgreSQL (`awm migrate-db`) is commit `302c74ee` of `main`: migrate with that one first ([docs/DEPLOY.md](docs/DEPLOY.md#postgresql)).
- **Time travel (one project, without a backup file).** The Timeline tab has a *Time travel* slider: pick a moment and open the board as it was then, rebuilt from the activity log (read only, with cards marked *changed* / *removed since* and a list of tasks *added since*). **Restore this moment** writes that state back to the project's tasks and subtasks: it asks for confirmation with the number of changes, first saves a copy of the whole database as `awm-pre-restore-<timestamp>.dump` in the backup directory, then applies everything in one transaction (tasks and subtasks created since go to the trash, nothing is hard-deleted). Milestones, note entries, documents, questions, templates and webhooks are not touched. The restore is logged like any other change, so it can itself be undone by restoring to a moment just before it, or completely with `awm import` of the pre-restore copy. Limits: only history written by this version on carries the earlier values of edited fields (older edits show as *unknown* and are left as they are), notes come back only while their note version is kept (the last 20 per task / subtask), and purged tasks are gone. Details: [docs/CONTRACT.md](docs/CONTRACT.md#time-travel).
- **Scheduled backups.** `awm serve` backs up the database every day at 03:00 by default. Only the instance that holds the leader lease runs the backup, so a blue/green board backs up once. Settings are environment variables:
  - `AWM_BACKUP_CRON`: a 5-field cron expression or macro (default `0 3 * * *`). `off` disables scheduled backups.
  - `AWM_BACKUP_TZ`: the time zone the cron is read in (default the time zone of the process, i.e. `TZ` in a container).
  - `AWM_BACKUP_KEEP`: how many of the newest files to keep per group (default 14, `0` = no count limit).
  - `AWM_BACKUP_MAX_AGE_DAYS`: delete files older than this many days (default 30, `0` = no age limit).

  Retention runs in the backup directory (`AWM_BACKUP_DIR`) on two groups: `awm-<stamp>.dump` (scheduled and `awm backup` default names) and `awm-deploy-<stamp>.dump` (deploy backups); `.db` / `.db.gz` backups of older releases with the same names are pruned with them. The newest file of each group is always kept. `awm backup-prune [--dir]` runs the same retention on demand (`scripts/deploy.mjs` calls it after each deploy backup). Pre-import and pre-restore copies (`awm-pre-import-*`, `awm-pre-restore-*`) and other files are never deleted. Every run writes `awm-backup-state.json` in the backup directory. `GET /api/health/details` (authenticated) shows the schedule under `backup`: the next run and the last result. Each run also records `backup.completed` or `backup.failed` in every project's activity, so webhooks can subscribe to these types (group "System").

  If the server is not running all the time, set `AWM_BACKUP_CRON=off` and use the OS scheduler instead, e.g. daily at 03:00:
  - Linux / macOS (`crontab -e`): `0 3 * * * AWM_DATABASE_URL=postgres://awm:<password>@127.0.0.1:5432/awm /path/to/AgentWorkingManager/target/release/awm backup >> ~/.awm/backup.log 2>&1`
  - Windows (once, in a terminal): `schtasks /Create /SC DAILY /ST 03:00 /TN "AWM backup" /TR "C:\path\to\AgentWorkingManager\target\release\awm.exe backup"` (set `AWM_DATABASE_URL` for the user with `setx` first)
- **Off-host copy.** `AWM_BACKUP_COPY` copies each new backup to another place. Unset or empty = no copy. Two forms:
  - An absolute directory without spaces, e.g. `/mnt/nas/awm`. The file is copied there and the same retention (`AWM_BACKUP_KEEP`, `AWM_BACKUP_MAX_AGE_DAYS`) runs in that directory.
  - Anything else is a shell command. `{file}` is replaced by the quoted path of the new backup, and the command also gets `$AWM_BACKUP_FILE`, e.g. `AWM_BACKUP_COPY='rsync -a {file} backup@nas:/srv/awm/'` or `AWM_BACKUP_COPY='scp {file} backup@nas:/srv/awm/'`.
  - `AWM_BACKUP_COPY_TIMEOUT_SEC` (default 600) kills a command that runs longer.
  - A failed copy keeps the local file. The run counts as failed: `backup.failed` with stage `copy`, and `stage: "copy"` in the state file.
  - The Docker image has no `rsync` and no `ssh`. In Docker, use a directory target on a bind mount. `docker-compose.yml` shows one, commented out.
- **Restore from the copy.** Put the file back into the backup directory: copy it with `rsync` / `scp` from the NAS, or in Docker use `docker cp <file> <container>:/data/backups/` (`/data` is the volume, so this works on a stopped container too). Then stop `awm serve` and run `awm import <file>`. In Docker, use the import steps above with the path where the file now is, then start the service again.

- **Docker / containers**: write backups to the data volume, e.g. `docker compose exec <active colour> awm backup --out /data/backups/awm.dump --force`; a backup written to the container's own filesystem is lost with the container. For `import`, stop the running colour first and run the import in a one-off container (`docker compose run --rm -T --no-deps <colour> import /data/backups/awm.dump --yes`; the image's entrypoint is `awm`), then start the colour again. `scripts/board-switch.mjs arrive` does all of this for the blue/green stack (see below).

There is no scheduled VACUUM: PostgreSQL's autovacuum does that work. Backup and import deliberately bypass the services layer: they write no activity rows and send no live events (except scheduled backups, which record `backup.completed` / `backup.failed` in every project); see [docs/CONTRACT.md](docs/CONTRACT.md#database-backup-and-restore).

### One board for Windows and Linux

A board can serve the same repositories from several systems, e.g. Windows and Linux in a dual boot. Each project keeps its primary `rootPath` plus `rootPaths`, the checkouts on the other systems. An agent that registers from a checkout the board does not know yet adds it to the list automatically. The same repository under another folder name or on another machine also lands on the same project: agents send their `origin` remote (`git remote get-url origin`) and the board matches it before the project name. You can edit the list in Settings → General. Links, the CLI and the hooks match any of the roots. The UI opens files under the root of the browser's OS. See [docs/CONTRACT.md](docs/CONTRACT.md#root-paths).

The database itself has to be reachable from both systems. A Docker volume lives inside one OS, so two installations mean two separate boards. Either point both at one PostgreSQL server on another machine (`AWM_DATABASE_URL`), or move the board when you switch (nothing shared live; the setup this repo uses): `scripts/board-switch.mjs leave` before you shut one system down, `arrive` after you boot the other. Only one copy is current at a time.

#### Switching with board-switch.mjs

```bash
node scripts/board-switch.mjs leave  --to   /mnt/shared/awm     # before shutting down (Linux, Docker stack)
node scripts/board-switch.mjs arrive --from /mnt/shared/awm     # after booting; asks [y/N], --yes in scripts
node scripts/board-switch.mjs leave  --to D:\awm --native       # Windows with a native `awm serve` (PowerShell, repo root)
node scripts/board-switch.mjs arrive --from D:\awm --native     # stop `awm serve` first, start it again afterwards
node scripts\board-switch.mjs arrive --from D:\awm              # Windows with Docker Desktop instead
node scripts/board-switch.mjs arrive --from /mnt/shared/awm --dry-run   # print the steps only
```

- **leave** writes a consistent `awm backup` of the board to `<dir>/awm.dump` (the previous one is kept as `awm.prev.dump`) and a sidecar `<dir>/awm-switch.json` (host, OS, time, mode, project and task counts, size, sha256). The board keeps running and nothing in it changes, so run it last: whatever agents write after it is not in the file. In Docker mode the backup is taken inside the active colour (or a one-off container when none runs) and streamed out through `docker compose exec -T`, so no bind mount is needed (snap Docker cannot mount `/mnt` or `/media`).
- **arrive** prints the sidecar, refuses a file whose sha256 does not match it (an incomplete copy), and asks for confirmation (`--yes`; without a terminal it refuses). Docker mode then copies the file into the volume while the board still runs, stops the running colour (a planned stop of a few seconds, the only manual stop of a colour that is fine), runs `awm import` in a one-off container on the same volume and starts the colour again, also when the import failed. `--native` runs `target/release/awm import` directly on the database of `AWM_DATABASE_URL` (build first with `node scripts/cargo.mjs build --release -p awm-cli`); it refuses while an `awm serve` answers on `AWM_PORT`.
- **Undo**: `import` keeps the replaced board as `awm-pre-import-<timestamp>.dump` in the backup directory (`/data/backups` in the volume, `<AWM_HOME>/backups` natively); import it back the same way (see "Docker / containers" above).
- Before **arrive**, check the time in the sidecar: an old file means `leave` was forgotten on the other system. Arriving it anyway throws away what was done here since then (it is still in the safety copy).
- `-p <project>`, `AWM_PORT` and `AWM_VOLUME` select a stack like `scripts/deploy.mjs` does.

**One-time setup.**

1. **Shared partition.** Pick an NTFS partition both systems see (`lsblk -f` lists the candidates and their UUIDs) and mount it on Linux at a fixed path. This needs root, so it is done by hand: `sudo mkdir -p /mnt/shared`, add to `/etc/fstab` (the example is this repo's setup: `nvme0n1p1`, UUID `FE305011304FCF79`; use your partition's UUID)

   ```
   UUID=FE305011304FCF79  /mnt/shared  ntfs3  uid=1000,gid=1000,umask=077,nofail,x-systemd.automount  0  0
   ```

   then `sudo systemctl daemon-reload && sudo mount /mnt/shared` and `mkdir -p /mnt/shared/awm`. `uid`/`gid` are your user's (`id -u`, `id -g`); `umask=077` keeps the backups readable only by you (they hold the whole board, unencrypted); `nofail` boots fine without the disk. On Windows the same folder is e.g. `D:\awm` (the drive letter of that partition).
2. **Windows: turn off Fast Startup and hibernation** (`powercfg /h off` in an admin terminal). Otherwise Windows leaves the partition marked in use and Linux mounts it read-only or not at all.
3. **Windows board.** Run a native `awm serve` (`pnpm install && pnpm build`, `node scripts/cargo.mjs build --release -p awm-cli`, a local PostgreSQL, `pnpm serve`; switch with `--native`): it avoids Docker Desktop's WSL disk. Docker Desktop with this repo's compose stack also works (`node scripts/deploy.mjs` once from a checkout there, then switch without `--native`); both read the same switch file.
4. **First switch.** Run `leave` on the system that has the current board (today: Linux), boot the other and run `arrive`. The old board there (e.g. the stale Docker Desktop volume on Windows) is replaced; its data stays in the `awm-pre-import-*` safety copy. Once you have checked the result, an unused Windows stack can go: with the board native on Windows, `docker compose -p agentworkingmanager down` there and later `docker volume rm agentworkingmanager_awm-data agentworkingmanager_awm-pg-data` (on Windows only: on Linux those volumes are the live board).

## Operations

### Live updates across processes

Writes made by another process on the same database (the other colour while a blue/green deploy overlaps, or a direct-DB CLI command such as `awm user` or `awm purge`) reach open board tabs through the event relay: every emitted live event is also written to the `server_events` table and each `awm serve` reads it when PostgreSQL notifies it (a 500 ms poll is the fallback). The leader deletes rows older than 5 minutes. `AWM_EVENT_RELAY=off` turns it off (one process only). Details: [docs/CONTRACT.md](docs/CONTRACT.md#event-relay-cross-process-live-events).

### Logging

`awm serve` writes structured log records, one per line: debug / info to stdout, warn / error to stderr. The logger is built in (`crates/awm-core/src/log.rs`).

- `AWM_LOG_FORMAT=json|pretty`: `json` writes one JSON object per line (`{"time","level","subsystem","msg",...fields}`), for `docker compose logs`, `jq` or a log shipper; `pretty` writes `HH:MM:SS.mmm LEVEL [subsystem] msg key=value` (colours on a terminal unless `NO_COLOR` is set). Default: `pretty` when stderr is a terminal, else `json`. The Docker stack sets `json`.
- `AWM_LOG_LEVEL=debug|info|warn|error|silent` (default `info`; an unknown value is `info`). In Docker: `AWM_LOG_LEVEL=debug node scripts/deploy.mjs`.
- `subsystem` names the part of the server: `server` (start, shutdown, leader election, event relay, watchers), `http` (access log, unhandled errors), `sweeper` (with `sweeper: stale|archive|notification|backup`), `scheduler`, `agents` (invalid `AWM_INBOX_BACKLOG_MINUTES`), `branch-check` (debug records of the commits-on-main check), `outbox` (notifications), `webhooks`, `mail`, `push`, `github` (PR status, commit metadata) and `agent-auth` (non-`ok` agent credential checks, with `agentId`, `outcome`, `transport`, `route`, `ip`, `user`). `AWM_LOG_LEVEL` applies to all of them; there is no per-subsystem filter (filter the JSON output, e.g. `jq 'select(.subsystem=="github")'`).
- **Request id.** Every HTTP response carries `x-request-id` (the request's own one when it is 1..128 chars of `[A-Za-z0-9._-]`, else a generated id). Records about that request (the access log, an unhandled 500) carry the same `requestId`, plus `agentId` (from `x-awm-agent-id`) and `userId` when known, so a failing call from an agent or the UI can be found in the log: `docker compose -p agentworkingmanager logs awm-blue awm-green | grep <request id>`.
- **Access log.** One `http` record per request (`method`, `path`, `status`, `ms`, `requestId`, `agentId`, `userId`), at `debug`, or at `info` with `AWM_LOG=1`; `GET /api/health` (the health checks) stays at `debug`.

Examples:

```bash
AWM_LOG_FORMAT=pretty AWM_LOG_LEVEL=debug pnpm awm serve       # everything, readable
docker compose -p agentworkingmanager logs --no-log-prefix awm-blue | jq -c 'select(.level=="error")'
```

## Security notes

- The server binds to `127.0.0.1` by default and needs **no token** there: only programs on your machine can reach it.
- **API token.** As soon as it binds to another address (`--host 0.0.0.0`, `--host <LAN-IP>`), `/api` and `/mcp` require a bearer token from every non-loopback client. The token is `--token`, else `AWM_TOKEN`, else `~/.awm/token` (`$AWM_HOME/token`); when none exists the first start generates a random 256-bit token, saves it there (mode 0600) and, when stdout is a terminal, logs a `#token=` login link once (otherwise the log only names the file). Rotate it by editing or deleting the file and restarting (open browsers then show the token form again; MCP clients need the new value). `--no-auth` / `AWM_AUTH=off` turns this off with a warning: then anyone who can reach the port can read and change every task.
  - Clients on the server machine (Claude Code, the plugin, `awm task`, the browser at `localhost`, the Vite dev proxy) are exempt, because they connect from loopback (or from an address in `AWM_LOCAL_PEERS`, such as the Docker host for a container). `AWM_TOKEN_LOOPBACK=1` requires the token from them too; set it when a reverse proxy or tunnel on the same machine (nginx, ngrok, cloudflared, `tailscale serve`) forwards outside traffic, since that traffic arrives from loopback as well. For a proxy on another host or in another container, `AWM_TRUST_PROXY=<proxy address or subnet>` makes AWM use the client address from its `X-Forwarded-For` instead, so an outside client is not local; trust only the proxy (see docs/CONTRACT.md#reverse-proxy).
  - Browsers log in with `POST /api/auth`, which sets an HttpOnly, SameSite=Strict cookie for `/api` (30 days); the page never stores the token. MCP and CLI clients send `Authorization: Bearer <token>`.
  - TLS is off by default: over plain HTTP the token can be sniffed on the network. Beyond a trusted LAN, use `--tls-cert` / `--tls-key` or put a TLS-terminating reverse proxy in front (and set `AWM_TOKEN_LOOPBACK=1` if it runs on the same machine).
  - The server token grants full access; `x-awm-agent-id` attribution is verified only with agent credentials (next bullet, `AWM_AGENT_AUTH`).
- **Agent credentials.** `x-awm-agent-id` on its own is only attribution. `register_agent` issues each agent a secret (returned once as `agentSecret` and `agentCredential` = `<agentId>.<agentSecret>`); the plugin stores it and hands the model the compound as its `agentId`, which the server accepts on MCP calls and REST (`x-awm-agent-id`). `AWM_AGENT_AUTH=off|warn|on` sets the verification (default `warn`: nothing is rejected, mismatches are logged and counted in `awm_agent_auth_total`; `on`: a missing or wrong credential is refused with 403 / an `isError` result). Lost secret: an admin issues a new one with `POST /api/agents/:id/secret` (the old one stops working). Switch to `on` only when every client runs plugin >= 0.66.0. In the Docker setup put `AWM_AGENT_AUTH=on` in the host `.env` (the compose file passes it to both colours) and run `node scripts/deploy.mjs`. Details in docs/CONTRACT.md "Agent credentials".
- **Named users.** Several people can share one board, each with their own token: the **Users** page (or `awm user add <name> --role member|viewer|admin`) creates a user and shows a login link (`http://<board>/#token=...`) once; send it privately. Only a SHA-256 hash of each token is stored. The server token becomes the first admin (`admin`, flagged "server token") at start. Roles: `admin` manages users, `member` reads and changes the board, `viewer` is read-only (403 on writes and on `/mcp`). **New login link** rotates a user's token (their old link and browser sessions stop working); **Deactivate** refuses it at once. Notes, messages, answers and activity then show who did it, and agents can address a question to one person (`ask_human` `toUser`). On a server without a token (the loopback default, or the Docker setup with `AWM_AUTH=off`) users only add names: requests without a login are still the anonymous local owner with full access, so roles protect nothing there; bind with a token when you need them enforced (the Docker setup has one by default). See [docs/CONTRACT.md](docs/CONTRACT.md#users).
- **Upgrade note**: if you already ran AWM with `--host <addr>`, the next start generates a token and remote clients get `401` until they are configured (browser: the printed link or the token form; Claude Code: see "Remote server" below). `--no-auth` restores the old behaviour.
- **Remote server** (Claude Code on another machine): the project is found by the repository's `origin` remote, so a clone in a differently named folder joins the same project. in the project run `awm init --url http://<server-ip>:4000/mcp --token-env` and set `AWM_TOKEN` (the content of `~/.awm/token` on the server) in the environment Claude Code starts in; `awm init --check` shows whether it is set. For the plugin, set `AWM_MCP_URL=http://<server-ip>:4000/mcp` and `AWM_TOKEN` in the environment Claude Code starts in: `.mcp.json` reads both, and the hooks fall back to `AWM_MCP_URL` (set `AWM_URL` only when the hooks should use a different origin; see the plugin README "Configuration"). If Claude Code offers an OAuth "Authenticate" for AWM, the token is missing or wrong: AWM has no OAuth (its `/.well-known/*` URLs answer 404).
- **Limits.** Request bodies on `/api` and `/mcp` are capped at 1 MiB (`AWM_MAX_BODY_BYTES`; 413; the project import endpoint has its own larger cap, `AWM_IMPORT_MAX_BYTES`, default 10 MiB) and each client IP gets 600 requests per minute on `/api` and another 600 on `/mcp` (`AWM_RATE_LIMIT`, `AWM_RATE_WINDOW_MS`; 429 + `Retry-After`); `0` turns a limit off and an invalid value stops `awm serve` at start. Clients on the server machine (loopback, or `AWM_LOCAL_PEERS`) are not rate-limited (set `AWM_RATE_LIMIT_LOOPBACK=1` behind a local reverse proxy or tunnel that is not in `AWM_TRUST_PROXY`); the WebSocket upgrade and the static UI are never limited. Each client is counted by its IP. `X-Forwarded-For` is believed only from a proxy listed in `AWM_TRUST_PROXY`; otherwise clients behind one NAT or proxy share a budget. The Docker setup trusts its own proxy (see "Docker (zero-downtime updates)"). See [docs/CONTRACT.md](docs/CONTRACT.md#limits).
- **Health probes and containers.** `GET /api/health` is public (no token, no rate limit) and answers `{"status":"ok","name":"awm","serverVersion":...,"protocolVersion":...}` (`/api/health?ready=1` answers 503 `"draining"` while the server shuts down, for load balancers); point Docker / Kubernetes readiness and liveness probes at it, not at `/api/projects` (that returns 401 on a non-loopback bind, so pods never become Ready and the liveness probe kills them). It still goes through the Host check: probe the container IP or `localhost`, which the wildcard-bind allowlist accepts, and do not set a custom `Host` header. When you bind `0.0.0.0` in a container, set `AWM_TOKEN` or keep `AWM_HOME` on the data volume; otherwise a new token is generated on every restart and all clients and browser logins break.
- Every request (UI, `/api`, `/mcp`) must carry an allowed `Host` header: localhost, 127.0.0.1, [::1], the bind host when it is a specific address, and for `0.0.0.0` / `::` the machine's interface IP addresses (not host names). This guards against DNS rebinding. `/api` and `/mcp` also enforce a CSRF check: state-changing requests that carry an `Origin` header must come from an allowed host or the Vite dev server (`localhost:5173`). Requests without `Origin` (curl, MCP clients) pass. Both checks run before the token check.
- **Metrics (`GET /metrics`).** Prometheus text with operational numbers only (request timings by route, queue sizes, WebSocket, sweeper and database size counters): no task, note or user content. It follows the same rule as `/api` (a token from non-loopback clients, loopback exempt unless `AWM_TOKEN_LOOPBACK=1`). `AWM_METRICS_TOKEN` is an extra bearer credential that opens only this route, so a scraper need not hold the API token. The route is never rate-limited, so scrapes do not use up the budget. See docs/DEPLOY.md "Monitoring with Prometheus".
- **Plain HTTP on the LAN.** Without TLS the API token travels in clear text and can be read by anyone on the network path. Terminate TLS in a reverse proxy or start `awm serve` with `--tls-cert` / `--tls-key`. The generated `#token=` login link is printed to the log only on a terminal; in a container the log names the token file instead. Report vulnerabilities as described in SECURITY.md.
- **Webhook secrets and backups.** Webhook URLs, signing secrets and header values are stored in clear in the database, so they are also in every backup (`awm backup`, `AWM_BACKUP_COPY`): protect the backup directory and off-host copies like the database itself.
- Data is stored unencrypted in the PostgreSQL database; don't put secrets in task notes. Webhook URLs (Slack / Discord URLs are secrets themselves), signing secrets and header values are stored there in plain text too; the API never returns them.
- **GitHub issues** use your GitHub token (env or `gh auth token`), kept in server memory only (never stored in the database, logged or returned). On a non-loopback `--host` the GitHub routes work only when the API token is on (the default) or with `AWM_GITHUB_REMOTE=1`; with `--no-auth` they answer 503, because anyone on the network could otherwise read your private issues or create issues as you. The GitHub token and the AWM API token are unrelated.
- **Outgoing webhooks** send board data off the machine. Anyone who can use the API can add a webhook (with `--no-auth` on a LAN address, anyone on that network); agents cannot, as there are no MCP tools for webhooks. Requests are SSRF-guarded: http(s) only, every resolved address is checked and the connection is pinned to it, redirects are not followed, link-local / cloud metadata addresses are always blocked, and loopback / private / LAN addresses only with `AWM_WEBHOOK_ALLOW_PRIVATE=1` (AWM's own port stays blocked even then). Proxy settings (`HTTPS_PROXY`) are not used.

## Development

```bash
pnpm test        # shared, web and plugin tests (vitest)
node scripts/cargo.mjs test -p <crate>   # server tests of one Rust crate (awm-core, awm-db, awm-http, ...)
pnpm parity      # black-box API suite (packages/parity) against target/release/awm, else target/debug/awm
pnpm check       # consistency checks, no tests (the merge gate, with pnpm lint and the tests of the changed files)
pnpm typecheck   # tsc in all packages
pnpm lint        # Biome check, then cargo fmt --check and clippy; read-only, exits non-zero on any finding (the merge gate, no CI)
pnpm format      # Biome: formatting, safe fixes and import order (writes files)
pnpm build       # shared -> web (sequential); the server: node scripts/cargo.mjs build --release -p awm-cli
pnpm e2e         # build the UI, then Playwright browser tests (Chromium) against a throwaway server (target/release/awm)
```

### Browser tests (Playwright)

The web unit tests render components to static markup in Node, so nothing there clicks, drags or keeps a WebSocket open. `packages/web/e2e` covers those paths in a real Chromium:

- `login`: the token form, a wrong token, the `awm_token` cookie, staying logged in after a reload.
- `create-task`: the project header's "New task" dialog, checked over REST and on the board.
- `palette`: search, a status action and "Open task" in the command palette.
- `kanban-dnd`: dragging a card to another column by its handle; the new status is checked over REST.
- `task-page`: adding a note on the task page.
- `ws-reconnect`: the server stops and starts again; the client reconnects, resyncs and shows a change made while it was offline.
- `tips`: `/tips` shows the empty state, then a stored Features tips report (its own server).
- `playbook`: a parameterised template in the "New task" dialog ("Run playbook" fields, required value, substitution).

`pnpm e2e` (repo root) builds the shared types and the UI and runs the specs; build the server first (`node scripts/cargo.mjs build --release -p awm-cli`). Each run starts the built server (`target/release/awm serve`; `AWM_E2E_BIN` names another binary) on 127.0.0.1 with a random port, a random `--token`, `AWM_TOKEN_LOOPBACK=1` (so the login form is used), a temp data dir and its own database on a throwaway PostgreSQL (started by the script, Docker needed), and removes them afterwards; your `~/.awm` is never touched. `pnpm --filter @awm/web e2e` reruns the specs without building (rebuild the web package after changing `src`). Extra arguments go to `playwright test`, e.g. `pnpm e2e e2e/login.spec.ts` or `pnpm e2e --repeat-each=3`.

Playwright follows `@playwright/test` in `packages/web/package.json` (`^1.55.1`); each release needs its own Chromium build. If the browser is missing (`Executable doesn't exist`, e.g. after a dependency update), run `pnpm --filter @awm/web exec playwright install chromium` once. On a failure the trace and screenshot are kept in `packages/web/test-results` (`pnpm --filter @awm/web exec playwright show-trace <trace.zip>`). There is no CI: run the specs of the changed area (`pnpm e2e e2e/<area>.spec.ts`) locally as an optional check before merging web changes.

```
packages/
  shared/   zod schemas + types shared by server and web (the contract); exported to crates/awm-shared/contract/schemas.json by scripts/export-contract.mjs
  web/      React + Vite + Tailwind + TanStack Query UI
  parity/   black-box API suite (HTTP / MCP / WebSocket) and the load generator: `pnpm parity`, `pnpm load`
crates/           the server (Rust workspace)
  awm-cli/          binary `awm`: serve, init (and CLAUDE.md block), export, backup / import, purge, REST-client `awm task` / `awm status`, worker
  awm-core/         services: business logic + activity log + event bus emits; protocol texts in protocol/
  awm-db/           PostgreSQL (sqlx), migrations (src/migrations.rs + migrations-pg/<id>.sql)
  awm-http/         axum: REST routes, MCP server and tools, WebSocket, static UI, origin/host guards
  awm-integrations/ mail, Web Push, GitHub, webhooks
  awm-test-features/ no code: equal dependency features in the tests of all server crates
  awm-jobs/         background jobs
  awm-shared/       wire types
  awm-client/       the plugin's native client, no server crates (docs/INSTALL-NATIVE.md "Plugin client")
docs/CONTRACT.md  REST/WebSocket/activity contract
plugin/           Claude Code plugin (MCP config, hooks, skills); .claude-plugin/marketplace.json lists it
```

## License

[MIT](LICENSE)
