---
name: awm-ship
description: This skill should be used when the user says "awm ship", "ship this task", "open the PR and merge it", "merge and deploy", "finish the branch" or when a task's code is committed and has to reach the main branch on the AWM (AgentWorkingManager) task board. Runs the finishing workflow - gates, PR, the merge-deploy lease, number re-check, merge, deploy, cleanup - the way the repo's CLAUDE.md prescribes.
---

# AWM ship: from a committed branch to merged and deployed

The repo's `CLAUDE.md` decides how this repo finishes (merge command, checks, deploy); read its "Finishing" section first and follow it where it differs from the defaults below. This skill adds the board side: gates, the `merge-deploy` lease and the reserved numbers. Reuse this session's `agentId` (none: `/awm:awm-start`) and the task id (`Current task #T`). `<dir>` = the directory of the `awm-doc.mjs` path in the session-start context (none: tell the user to start a new session; stop). Never ship from the main branch: work on a feature branch (in a worktree, git on the main checkout is blocked).

Arguments: `[taskId] [--no-deploy]`. Ship only what is committed: uncommitted files or unpushed work you did not make: ask.

## Steps

1. **Before the PR.** Related tests, typecheck and lint through `node "<dir>/awm-test.mjs" <test|typecheck|lint> --task <taskId> -- <command>`. With a SessionStart "Gates" line: `node "<dir>/awm-gate.mjs" --task <taskId> --agent <agentId>` (exit 3 = a gate failed: fix, commit, rerun). Then `git push -u origin <branch>` and `gh pr create` (title and body from the handoff draft, `node "<dir>/awm-handoff.mjs" --task <taskId>`).

2. **Take the lease, only if the merge needs it.** The lease serialises reserved numbers (migration, protocol, plugin version) and deploys:

   ```
   node "<dir>/awm-lock.mjs" acquire --if-needed --agent <agentId> --task <taskId> --owner "<ticket>"
   ```

   Run it as its own Bash call with `timeout: 600000`. It prints `held lease merge-deploy token=<token>`; exit 3 = still queued: run it again (each call is a heartbeat). Without the script: MCP `acquire_lease {name: "merge-deploy", wait: true, timeoutSec: 50}`, repeated until acquired. No notes about queueing. From here on release the lease on every path, success or failure.

   `no lease needed` (exit 0, no token): merge now, without queueing. `git fetch origin && git merge origin/main`, run the merge gate, push, then step 4 (main moved and it conflicts: merge `origin/main` again). If the change needs a deploy, take the lease after the merge with a plain `acquire` (no `--if-needed`) and go to step 5. Run `acquire --if-needed` again after a merge of `origin/main` that made you renumber. It asks `awm-lock.mjs need`, which reads `numberedPaths` / `numberedLinePatterns` of `.claude/awm.json`; without them every merge needs the lease.

3. **Inside the lease: bring in main and re-check numbers.** `git fetch origin && git merge origin/main` (resolve conflicts). Call `reserve_number` again for every number the change carries (migration, protocol, plugin version) with the floor from this freshly merged main, with the agentId that holds the lease: that value is final (int counters: main+1, else call again with the right floor; numbers reserved outside the lease were provisional). Use it, and renumber and rerun the related tests whenever it differs from the one in your files (`superseded` may be null). Then the repo's merge gate (e.g. `pnpm check` and `pnpm lint`; fix every error), `git push`.

4. **Merge.** `gh pr merge <number or branch> --merge --delete-branch --repo <owner>/<repo>`. With `--repo` gh deletes only the remote branch and leaves the worktree alone (plain `--delete-branch` also deletes the local branch and switches to main, which fails in a worktree). Rejected: fix, push, retry; never leave an open PR behind.

5. **Deploy** (skip with `--no-deploy`, for docs-, plugin- or scripts-only changes the repo says need none). In a worktree: `git fetch origin && git checkout --detach origin/main`. `post_message` one line, run the repo's deploy command exactly as `CLAUDE.md` gives it (never an ad-hoc build, never stop a running service by hand), then check health and, after a protocol bump, the version the health endpoint reports. A merge or deploy that outlasts the lease ttl: `node "<dir>/awm-lock.mjs" renew --agent <agentId> --token <token> --ttl <sec>` first.

6. **Release and clean up.** `node "<dir>/awm-lock.mjs" release --agent <agentId> --token <token>` as soon as the health check passed (or the step failed). One `add_note`: the merged SHA and the health result. Then the worktree is clean and detached at `origin/main`; delete the merged local branch (`git branch -D <branch>`, from a checkout that is not on it; leave `worktree-agent-*` branches to the harness). Do not remove the worktree you stand in: name its path in the report, the main session removes it.

7. **Hand off.** `/awm:awm-handoff` (`update_task` done with the summary; `followUps` holds real follow-up work only, never "review / merge / deploy").

## Notes

- Steps 3 and 6 apply to a lease you hold; without one there is nothing to release.
- The lease frees itself when the holder goes stale or after 30 minutes; keep it as short as possible (related tests only inside it). A parked agent's wait does not extend it: a detached run that needs the lease takes `node "<dir>/awm-lock.mjs" hold --token <token> --pid <pid> --agent <agentId>` (renews while `<pid>` lives, releases when it exits).
- `awm-lock.mjs status --agent <agentId>` shows the holder and the queue. Fallback flock file `/tmp/awm-merge-deploy.lock` (no agent, `--local` or board unreachable): never delete it.
- The script and this skill never change settings, `.env` or other agents' branches and worktrees.
