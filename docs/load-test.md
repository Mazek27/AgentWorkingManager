# Load test (AWM-772)

`pnpm load --db <backup.db> [--agents 20,100,500] [--duration 60] [--think-ms 1000] [--read-ratio 3] [--out report.json]`
(`packages/parity/load.ts`). It starts a throwaway server through the parity harness (`startTarget`, free
loopback port, temp dir, token) on a **copy** of a backup file made by `awm backup` (never the live database), then plays
N agents for `--duration` seconds. The target is the harness target: `target/release/awm`, else `target/debug/awm` (`--target <binary>` or
`AWM_PARITY_TARGET` names another one). Not part of `pnpm parity`. The baseline below was measured on the Node
server, which has since been removed; it is kept for comparison.

## Model

- Each agent registers in the busiest project of the copy, creates one task (3 subtasks, 2 criteria) and then loops:
  pick a call by weight, wait an exponential think time (mean `--think-ms`, 1000 ms), repeat. Setup is not measured.
- **Write mix**: the activity log of the last 30 days (31,556 mapped rows of 125,042 in the copy, 2026-10-08 to
  2026-12-10; the backup has **no tool-call table**: the trace is opt-in per project and live-only). Types map to calls:
  note.added -> add_note, subtask.* -> update_subtask / add_subtasks, links.changed -> add_links, agent.registered ->
  register_agent, task.status_changed / updated -> update_task, task.created / claimed -> create_task,
  criterion.updated -> update_criterion, message.posted -> post_message, task.check_reported -> report_check,
  lease.acquired -> acquire_lease + release_lease. Other types are dropped.
- **Read mix is an assumption** (reads are logged nowhere): 3 reads per write (`--read-ratio`), split get_task 40 %,
  list_tasks 20 %, read_messages 15 %, REST task / tasks page 10 % each, REST activity 5 %.
- **Write-lock wait** (as measured for the baseline): the Node server had one synchronous better-sqlite3 connection (WAL, busy_timeout 5000), so there
  is no separate write queue: waiting is event-loop queueing, which hits reads and writes alike. Measured from outside:
  per call type p50 / p99, SQLITE_BUSY / "database is locked" matches, HTTP 5xx and timeouts per type, and a probe that
  calls `/api/health` (no database access) every 100 ms: its latency is the queue wait in front of the server. No
  server change was made. For the Rust server (sqlx + SQLite) and PostgreSQL the probe stays comparable; add a real
  lock-wait metric there.

## Baseline: Node server + SQLite (2026-12-11, server since removed)

Machine: AMD Ryzen 7 2700X, 8 cores / 16 threads, 30 GB RAM, Linux 7.0; load generator and server on the same host,
which also serves the live board. Server: Node 24, `AWM_EMBED=off`, copy of `awm-20261211-030017.db` (335 MB).
Each level ran 90 s measured (plus setup; all three levels 6 min 51 s together), think time 1000 ms, read ratio 3.

| agents | offered calls/s | achieved calls/s | writes/s | errors (BUSY / 5xx / timeout) | health probe p50 / p99 | server busy (sum of request seconds / 90 s) |
|---|---|---|---|---|---|---|
| 20 | ~20 | 19.6 | 4.9 | 0 / 0 / 0 | 1.4 / 132 ms | 0.35 |
| 100 | ~100 | 62.1 | 15.9 | 0 / 0 / 0 | 333 / 2,567 ms | ~0.95 |
| 500 | ~500 | 64.8 | 15.7 | 0 / 0 / 0 | 254 ms / 52 s (7 samples) | saturated |

The server saturates at about **63 calls/s (16 writes/s)**: one thread at 100 % CPU, ~16 ms of work per call on this
database. Above that the achieved rate stays flat and latency is pure queueing. Zero SQLITE_BUSY: the single connection
never contends with itself, so the cost of the 100 / 500 levels is CPU on one core, not the write lock.

Per call type, p50 / p99 in ms (count in brackets); the full numbers are in the task note.

| call | 20 agents | 100 agents | 500 agents |
|---|---|---|---|
| get_task | 20.5 / 135 (536) | 389 / 6,176 (1,649) | 323 / 68,525 (1,738) |
| list_tasks | 39.5 / 170 (287) | 392 / 4,316 (822) | 339 / 71,475 (888) |
| read_messages | 8.3 / 107 (193) | 387 / 7,040 (638) | 321 / 70,749 (649) |
| rest:tasks_page | 16.5 / 147 (141) | 388 / 3,658 (416) | 319 / 61,010 (457) |
| add_note | 10.6 / 151 (79) | 388 / 4,831 (276) | 333 / 73,091 (262) |
| update_subtask | 9.7 / 119 (137) | 392 / 5,961 (414) | 327 / 52,489 (407) |
| update_task | 20.7 / 158 (39) | 386 / 6,721 (123) | 338 / 52,757 (104) |
| add_links | 12.8 / 68 (32) | 435 / 6,138 (79) | 313 / 78,920 (105) |
| create_task | 37 / 67 (21) | 396 / 4,635 (102) | 339 / 51,775 (92) |
| register_agent | 145 / 189 (36) | 513 / 9,542 (102) | 506 / 86,830 (99) |

Caveats: at 500 agents the generator itself is also loaded and p99 is the depth of a ~50 s queue, not a property of one
call; only calls that finished inside the window are counted. At 20 agents the p50 of a call is its own cost (register_agent
~145 ms and list_tasks ~40 ms are the heavy ones). The read ratio and the 1 s think time are assumptions: rerun with other
values before quoting a capacity.

## Rust server on PostgreSQL (AWM-778, 2026-12-24)

### Targets (accepted by the owner from AWM-772), 0 errors at every level

| agents | calls/s | p99 per call type | health probe p99 |
|---|---|---|---|
| 20 | - | <= 100 ms | - |
| 100 | >= 95 | <= 250 ms | <= 50 ms |
| 500 | >= 400 | <= 1 s | <= 100 ms |

### Setup

- **The data is generated, not the live copy.** `packages/parity/load-seed.ts` fills an empty board with about the live
  size: 260,149 rows in 66 tables, ~300 MB SQLite file, busiest project 2,500 tasks, 215,000 activity rows.
- Same machine as above (8 cores / 16 threads, 30 GB), release build of `awm`. PostgreSQL 17 in a container on
  127.0.0.1 with a volume and default durability (not the RAM disk of `scripts/pg-test.mjs`), `awm migrate-db` into
  it, a fresh database per level. 90 s per level, think time 1000 ms, read ratio 3.
- Server and load generator were pinned together to **3 CPUs**; the PostgreSQL container was not pinned.
- **The machine was busy with other work.** Each run started after the 1-minute load fell below 12, but the load was
  15-22 during the 100 and 500 runs (the run itself accounts for part of it). Read the numbers as a lower bound.

```sh
target/release/awm migrate --db /abs/seed.db
pnpm --filter @awm/parity exec tsx load-seed.ts /abs/seed.db
export AWM_DATABASE_URL=...            # an EMPTY, throwaway PostgreSQL database, never a board in use
target/release/awm migrate-db --db /abs/seed.db
pnpm load --db /abs/seed.db --agents 100 --duration 90     # one level per database
```

With `AWM_DATABASE_URL` set, the spawned server runs on that database; `--db` still gives the load generator its call
mix and the busiest project.

### Results

| agents | achieved calls/s | writes/s | errors | health p50 / p99 | worst p99 of a call type | target |
|---|---|---|---|---|---|---|
| 20 | 19.7 | 5.1 | 0 | 0.4 / 4.4 ms | 2,569 ms (create_task) | p99 missed (see below) |
| 100 | 98.0 | 25.0 | 0 | 0.2 / 17.4 ms | 2,373 ms (update_task) | rate and health met, **p99 missed** |
| 500 | 294.1 | 73.0 | 0 | 0.3 / 62 ms | 3,901 ms (lease) | health met, **rate and p99 missed** |

p50 / p99 in ms:

| call | 20 agents | 100 agents | 500 agents |
|---|---|---|---|
| get_task | 12 / 1,499 | 12 / 663 | 574 / 2,613 |
| list_tasks | 17 / 136 | 15 / 112 | 573 / 2,572 |
| read_messages | 5 / 46 | 4 / 974 | 1,121 / 3,539 |
| add_note | 7 / 73 | 7 / 1,964 | 1,122 / 3,670 |
| update_subtask | 14 / 84 | 14 / 1,461 | 1,143 / 3,601 |
| update_task | 14 / 2,488 | 14 / 2,373 | 1,134 / 3,518 |
| create_task | 42 / 2,569 | 46 / 1,246 | 1,244 / 3,263 |
| register_agent | 82 / 113 | 91 / 2,341 | 764 / 2,344 |
| rest:task | 10 / 19 | 10 / 35 | 17 / 121 |
| rest:tasks_page | 21 / 35 | 19 / 43 | 29 / 123 |
| rest:activity | 2 / 14 | 2 / 23 | 4 / 78 |

### Where the time goes

- **500 agents: the queue for the single writer.** On PostgreSQL one write transaction runs at a time (advisory lock,
  CONTRACT "Database selection and writers"), and every MCP call with an `agentId` first writes the heartbeat in a
  transaction of its own. So a read call (`get_task`, `list_tasks`) queues once (p50 ~0.57 s), a write twice
  (p50 ~1.1 s), while REST reads, which take no lock, stay at 4-29 ms p50.
- `synchronous_commit=off` did not help (A/B, 45 s each: 301 calls/s with `on`, 258 with `off`, i.e. within the noise
  of this machine), and `pg_test_fsync` gives ~0.6 ms per `fdatasync`: the commit flush is not the limit. The limit is
  the length of the locked transaction (several round trips) on a loaded host with 3 CPUs for server and generator.
- **The multi-second tail at 20 and 100 agents did not reproduce.** A second 20-agent run of 45 s with
  `log_min_duration_statement=300` had no slow statement during the load and a p99 of at most 132 ms (4 of 17 call
  types still above 100 ms, on few samples). The cause of the first tail is not established; load from other work on
  the host is the likely one.

The heartbeat was taken off the lock in AWM-907; the rerun follows.

### After AWM-907: heartbeat off the write lock (2026-12-24)

A live agent's heartbeat no longer takes the advisory lock. Same setup as above (release build, PostgreSQL 17 with
default durability, generated data: 260,513 rows copied, a fresh database per level, 90 s, server and load generator
on 3 CPUs, PostgreSQL not pinned). The machine was again shared with other work:

| level | 1-minute load before / after |
|---|---|
| 100 | 11.4 / 10.6 |
| 500 | 12.5 / 20.0 |

The 20-agent level was not rerun (the 1-minute load was 28 by then).

| agents | achieved calls/s | writes/s | errors | health p50 / p99 | worst p99 of a call type |
|---|---|---|---|---|---|
| 100 | 96.9 | 24.5 | 0 | 0.2 / 14.4 ms | about 1.9 s (writes) |
| 500 | 270.1 | 66.6 | 0 | 0.5 / 68.7 ms | about 5.4 s (writes) |

| target | 100 agents | 500 agents |
|---|---|---|
| 0 errors | met | met |
| calls/s (>= 95; >= 400) | met (96.9) | **missed** (270.1) |
| health p99 (<= 50 ms; <= 100 ms) | met (14.4 ms) | met (68.7 ms) |
| p99 per call type (<= 250 ms; <= 1 s) | **missed** (writes) | **missed** (writes) |

p50 / p99 in ms:

| call | 100 agents | 500 agents |
|---|---|---|
| add_links | 12 / 1,907 | 1,958 / 5,054 |
| add_note | 6 / 1,761 | 1,881 / 5,043 |
| create_task | 42 / 525 | 2,050 / 5,340 |
| get_task | 11 / 39 | 76 / 581 |
| lease | 7 / 566 | 1,777 / 4,846 |
| lease_release | 6 / 52 | 1,875 / 4,610 |
| list_tasks | 14 / 53 | 77 / 591 |
| post_message | 7 / 1,902 | 1,888 / 5,065 |
| read_messages | 4 / 1,323 | 1,883 / 5,002 |
| register_agent | 93 / 145 | 2,143 / 5,351 |
| report_check | 6 / 20 | 1,993 / 5,192 |
| rest:activity | 2 / 21 | 25 / 187 |
| rest:task | 9 / 36 | 53 / 364 |
| rest:tasks_page | 18 / 54 | 59 / 276 |
| update_criterion | 6 / 1,935 | 1,920 / 5,174 |
| update_subtask | 12 / 1,155 | 1,921 / 5,057 |
| update_task | 12 / 1,816 | 1,956 / 4,797 |

- **Reads no longer queue.** `get_task` / `list_tasks` p50 at 500 agents fell from about 574 ms to about 77 ms, close to
  the REST reads; at 100 agents their p99 fell from 663 / 112 ms to 39 / 53 ms.
- **500 agents is still limited by the single writer.** The calls that write (and `read_messages`, which marks messages
  read) now queue at p50 about 1.9 s, and the total rate did not rise (294 before, 270 now, under a different machine
  load). Removing the heartbeat's short transactions did not free enough of the writer. A likely reading, not measured:
  the other locked transactions take most of its time, so reaching 400 calls/s needs them to be shorter.
- At 100 agents the write calls still show a p99 of 0.5-1.9 s at a p50 of 6-12 ms. The cause is not established.
