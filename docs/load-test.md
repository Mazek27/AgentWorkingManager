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

## Proposed targets for the PostgreSQL stage

See the `OWNER QUESTION:` note on AWM-772.
