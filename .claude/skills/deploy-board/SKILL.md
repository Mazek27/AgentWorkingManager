---
name: deploy-board
description: Deploy or redeploy the AWM board container with zero downtime - deploy.mjs on the board host, or build here and ship the image over SSH. Also covers disk space refusals, Caddyfile changes, rollback images and the CLAUDE.local.md template. Use before any board deploy.
---

# Deploying the AWM board

- The board is updated by `node scripts/deploy.mjs`, run from the repo root **on the host that serves `AWM_MCP_URL`**. Running it on another machine does not update the board: it starts a local blue/green stack and health-checks `127.0.0.1:4000`. Never `docker compose up -d --build`, never `docker stop` / `docker compose stop` the active colour by hand. The script builds, backs up, starts the idle colour (blue/green behind the Caddy `proxy`), waits for health, then drains the old one. `--dry-run` shows the steps; `-p <project>` + `AWM_PORT` + `AWM_VOLUME` target a throwaway test stack. Deploying from a linked git worktree that has no `.env`, the script passes the main checkout's host `.env` to compose with `--env-file` (its first `[deploy] env file:` line says which file it used), so there is no need to copy it.
- PostgreSQL is the only database (docs/DEPLOY.md "PostgreSQL"): `AWM_DATABASE_URL` defaults to the compose `postgres` service, so the host `.env` needs only `AWM_PG_PASSWORD`. The script starts that service and never recreates or stops it (its volume follows the project name, so a `-p` test stack gets its own), backs up to a `.dump`, and refuses to deploy over a board that still runs on SQLite.
- Announce on the board with `post_message` before deploying.
- From a machine other than the board host: build the image here, ship it over SSH and run the script there without a build (`bash -lc`, so that `node` from a login-shell PATH is found). Host name, SSH user and alias are machine-specific and live in the git-ignored `CLAUDE.local.md` in the repo root (create it from the template below when missing):

  ```bash
  docker build -t awm:local .
  docker save awm:local | ssh <host> docker load
  ssh <host> 'bash -lc "cd <repo on host> && node scripts/deploy.mjs --no-build"'
  curl -s <board>/api/health
  ```

  `--no-build` keeps the rollback image itself: when the active colour runs a different image than the freshly loaded `awm:local`, the script tags the running one as `awm:previous` before switching (`tagPreviousIfReplaced` in `scripts/deploy.mjs`, README "Flow"). Building on the host instead requires its checkout to be on a clean `main`: `ssh <host> 'bash -lc "cd <repo on host> && git checkout main && git pull --ff-only && node scripts/deploy.mjs"'` (`--ff-only` stops instead of merging a diverged branch). Prefer the `docker save | ssh ... docker load` pipe over a `docker context` to the host: Docker installed as a snap cannot run the system `ssh` from inside its confinement.
- `CLAUDE.local.md` template (git-ignored; one per machine): the board host's name and LAN IP, the SSH user and `~/.ssh/config` alias, the repo path on the host, and anything else that is true only for this machine (remote-desktop profile, snap Docker).
- Disk: the script refuses to build under 3 GB free (`AWM_DEPLOY_MIN_FREE_GB`; it prunes old build cache and dangling images first under 10 GB) and prunes this project's dangling images and week-old build cache after a successful deploy, keeping the previous image as `awm:previous`. If it refuses, free space (README "Disk space": `docker builder prune -f`, stale worktrees) rather than reaching for `--skip-disk-check`.
- `deploy/Caddyfile` is baked into the `awm-proxy:local` image; Caddyfile changes need `node scripts/deploy.mjs --proxy` (~1 s gap).
- Migrations must be expand/contract (old and new server run on one DB for a moment; see docs/CONTRACT.md). A migration that rebuilds, drops or renames a table needs a planned stop/start deploy, noted in the PR.
