> History: the switch was done on 2026-12-28 and SQLite was removed in AWM-910; the commands below no longer exist.

# Switching the board from SQLite to PostgreSQL (AWM-778)

A planned stop/start on the board host, not blue/green: the two databases are not synced, so nothing may write
between the copy and the start on PostgreSQL. It needs the owner's go-ahead for the window.

Every command ran in the rehearsal of 2026-12-24 (a copy of the live database, a throwaway compose project on a
development machine, `-p awm-rehearsal-<pid>` instead of `-p agentworkingmanager`), except those marked **not run**
(there `deploy.mjs` also had `-p` and `--no-prune`, and the port was not 4000).

## What the rehearsal measured

245 MB SQLite file, about 263 000 rows in 66 tables, counts and checksums equal in every run. The development machine
was busy with other work (load 18 to 31, PSI `io full` 40 to 90 %), and the two windows differ by that; the board host
was **not measured**.

| In the window | First run | Second run |
|---|---|---|
| `stop` the colour | 18 s | 8 s |
| `migrate-db` (check, copy, verify, `ANALYZE`) | 265 s | 67 s |
| `deploy.mjs --no-build` until healthy through the proxy | 11 s | 6 s |
| **write stop** | **about 5 min** | **81 s** |

Plan a window of 10 minutes. Rollback took 21 s, a later blue/green deploy on PostgreSQL (with its `pg_dump`) 24 s.

The backup (31 to 104 s there) is taken before the window, while the board runs.

Disk: the PostgreSQL database was 267 MB and its volume 773 MB (with WAL) right after the copy; with WAL, dumps (41 MB each) and
the image (about 450 MB) keep **5 GB free** on the Docker data root. `deploy.mjs` itself refuses a build under 3 GB.

## `.env` on the host (never in git)

Two variables are added: `AWM_PG_PASSWORD` and `AWM_DATABASE_URL`. Hex passwords need no percent-encoding. A URL with
TLS (`sslmode=require`) does not work: the server is built without TLS. The compose service needs none.

## Before the window (no downtime)

1. Bring the host's checkout to the `main` that is being deployed (`ssh awm`, then `bash -l`). The host runs **its
   own** `docker-compose.yml` and `scripts/deploy.mjs`, also with `--no-build`. **Not run** (the host was not changed;
   on 2026-12-24 it was clean, on `main` at `f6dc654b`, far behind):

   ```bash
   cd ~/AgentWorkingManager
   git status --porcelain        # empty; otherwise stop and ask
   git pull --ff-only
   git log -1 --oneline          # the commit the image was built from
   ```

   Without this, the `f6dc654b` files know nothing of PostgreSQL: `up postgres` answers "no such service", and
   `deploy.mjs` with `AWM_DATABASE_URL` in `.env` starts a healthy colour that **silently serves the old SQLite file**,
   because compose does not pass the variable on. Writes would then go on into SQLite while the board looks switched.
2. The board already runs, on SQLite, the release that has PostgreSQL support (a normal deploy, after step 1). Then
   the switch and the rollback use one image, and the SQLite file has exactly the migrations `migrate-db` asks for.
3. Add the password and start PostgreSQL:

   ```bash
   cd ~/AgentWorkingManager
   df -h "$(docker info --format '{{.DockerRootDir}}')"
   printf 'AWM_PG_PASSWORD=%s\n' "$(openssl rand -hex 32)" >> .env
   docker compose -p agentworkingmanager up -d --no-deps postgres
   docker compose -p agentworkingmanager ps postgres    # healthy
   C=$(docker compose -p agentworkingmanager ps --services --status running | grep -E '^awm-(blue|green)$')
   echo "$C"
   ```

4. Try the copy on a copy of the data, to meet refused values now and not in the window:

   ```bash
   docker compose -p agentworkingmanager exec -T postgres psql -U awm awm -qc 'create database awm_check'
   docker compose -p agentworkingmanager exec -T $C awm backup --out /data/backups/awm-check.db.gz --force
   docker compose -p agentworkingmanager run --rm -T --no-deps --entrypoint sh $C -c \
     'mkdir -p /data/check && gunzip -c /data/backups/awm-check.db.gz > /data/check/awm.db'
   docker compose -p agentworkingmanager run --rm -T --no-deps \
     -e AWM_DATABASE_URL="postgres://awm:$(sed -n 's/^AWM_PG_PASSWORD=//p' .env)@postgres:5432/awm_check" \
     $C migrate-db --db /data/check/awm.db | tail -1
   docker compose -p agentworkingmanager exec -T postgres psql -U awm awm -qc 'drop database awm_check'
   docker compose -p agentworkingmanager run --rm -T --no-deps --entrypoint sh $C -c 'rm -r /data/check /data/backups/awm-check.db.gz'
   ```

5. Stop or pause the agents, announce the window on the board (`post_message`).

## The window

```bash
cd ~/AgentWorkingManager
C=$(docker compose -p agentworkingmanager ps --services --status running | grep -E '^awm-(blue|green)$')
docker compose -p agentworkingmanager exec -T $C awm backup --out /data/backups/awm-pre-postgres.db.gz --force

# 1. stop writes (the planned exception to "never stop the active colour": the owner approved the window)
docker compose -p agentworkingmanager stop -t 40 $C

# 2. point at PostgreSQL, then copy and verify; /data/awm.db is opened read-only and stays as it is
printf 'AWM_DATABASE_URL=postgres://awm:%s@postgres:5432/awm\n' "$(sed -n 's/^AWM_PG_PASSWORD=//p' .env)" >> .env
docker compose -p agentworkingmanager run --rm -T --no-deps $C migrate-db | tee ~/migrate-db.txt
```

Go on only if the last line ends with `counts and checksums equal: /data/awm.db -> PostgreSQL`. It prints table
names, counts and checksums, no content.

```bash
# 3. start on PostgreSQL (with no colour running it starts awm-blue and takes no backup)
node scripts/deploy.mjs --no-build
```

### Checks

```bash
curl -s http://127.0.0.1:4000/api/health            # status ok and a "pool" field = PostgreSQL
curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' http://127.0.0.1:4000/api/projects
docker compose -p agentworkingmanager logs awm-blue | grep -c '"level":"error"'    # 0
```

Then one real agent session: `/awm:awm-start`, claim or create a task, add a note (the rehearsal ran only
`register_agent` over MCP). Keep the watch period short: a rollback loses what was written after the switch.

### If `migrate-db` fails or refuses values

Nothing was written to either database. Go back and look at it outside the window:

```bash
sed -i '/^AWM_DATABASE_URL=/d' .env
docker compose -p agentworkingmanager start $C      # the same container, with its old environment
```

Refused values are listed as `table.column: reason (n row(s))`. Do not edit `/data/awm.db`. Copy it (step 4 of
"Before the window" makes such a copy in `/data/check/`), correct only the listed columns in the copy with SQL, run
`migrate-db --db <copy>` until it passes, and in the next window copy the stopped `/data/awm.db` again, apply the same
SQL to that copy and migrate from it. **Not run**: the live data had no refused value. The server image has no SQL
shell, so this needs `sqlite3` or Python on the host and the file from the volume.

## Rollback

The SQLite file is as it was when the colour stopped. **Writes made after the switch are lost.**

```bash
cd ~/AgentWorkingManager
C=$(docker compose -p agentworkingmanager ps --services --status running | grep -E '^awm-(blue|green)$')
docker compose -p agentworkingmanager stop -t 40 $C
sed -i 's/^AWM_DATABASE_URL=.*/AWM_DATABASE_URL=/' .env    # empty, not removed
node scripts/deploy.mjs --no-build
curl -s http://127.0.0.1:4000/api/health            # no "pool" field = SQLite
```

To switch again later, the target must be empty:

```bash
docker compose -p agentworkingmanager exec -T postgres psql -U awm postgres -qc 'drop database awm' -c 'create database awm'
```

and remove the empty `AWM_DATABASE_URL=` line before the window.

If the release itself is at fault and not the database, the previous image is `awm:previous` (README "Docker"); it must
also run with `AWM_DATABASE_URL=` empty. **Not run**.

## After the switch

- Deploys work as before (blue/green). The deploy backup and the scheduled one are `pg_dump` archives (`.dump`);
  restore: docs/DEPLOY.md "Backup and restore". `pg_dump` has no time limit: a hung dump holds up the deploy.
- Keep `/data/awm.db` and `awm-pre-postgres.db.gz` until the owner drops SQLite. Move the latter off the volume, or
  the backup retention prunes it after `AWM_BACKUP_MAX_AGE_DAYS`.
