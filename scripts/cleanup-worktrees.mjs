#!/usr/bin/env node
// Removes stale agent worktrees and merged branches. Dry-run by default: prints the plan, changes nothing.
//
//   node scripts/cleanup-worktrees.mjs [--apply] [--remote] [--base <ref>] [--remote-name <name>]
//                                      [--min-age-hours <n>] [--no-fetch] [--json]
//
// Default: `git fetch --prune <remote>` (--no-fetch skips it), base = origin/main, min age 24 h.
// --apply:          `git worktree remove` the stale worktrees (unlocking a stale lock first), `git worktree prune`,
//                   `git branch -D` the merged local branches (ancestry is verified here, so -D is safe even when the
//                   main checkout is behind).
// --apply --remote: additionally `git push <remote> --delete ...` for the merged remote branches (batches of 50).
//                   Without --remote the remote list is only printed.
// --json:           machine-readable plan/result on stdout.
// Exit: 0 ok, 1 a git command failed, 2 bad arguments.
//
// Kept worktrees: the main one, the one the script runs in, locked by a live process (Claude Code locks agent
// worktrees with "claude agent <id> (pid N start M)"), locked without a pid, HEAD not merged into base, uncommitted
// or untracked changes, younger than --min-age-hours. A branch is deleted when its tip is merged into base, it is not
// main/master/HEAD/the base branch, not checked out in a kept worktree, not the `worktree-agent-<id>` branch of a kept
// `agent-<id>` worktree and not the head of an open PR (`gh pr list`). If gh fails no remote branch is deleted.
// Squash merges are not detected (the repo uses merge commits). Dependency-free.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BATCH = 50;
const HOUR = 3_600_000;

// ---- pure helpers (exported for tests) ----

export function parseWorktreePorcelain(text) {
  const out = [];
  let cur = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line === '') {
      cur = null;
      continue;
    }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const val = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') {
      cur = { path: val, head: null, branch: null, bare: false, detached: false, locked: false, prunable: false };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (key === 'HEAD') cur.head = val;
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '');
    else if (key === 'bare') cur.bare = true;
    else if (key === 'detached') cur.detached = true;
    else if (key === 'locked')
      cur.locked = val === '' ? true : val; // true = locked without a reason
    else if (key === 'prunable') cur.prunable = true;
  }
  return out;
}

export function parseLockPid(reason) {
  if (typeof reason !== 'string') return null;
  const m = /\bpid (\d+)/.exec(reason);
  return m ? Number(m[1]) : null;
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

// Task id of a `feat/<id>[-slug]` style branch (ids are 12 chars of [A-Za-z0-9_-]), else null.
export function taskIdFromBranch(branch) {
  return /^(?:feat|fix|chore)\/([A-Za-z0-9_-]{12})(?:-|$)/.exec(branch ?? '')?.[1] ?? null;
}

export function localBaseName(base, remoteName) {
  return base.startsWith(`${remoteName}/`) ? base.slice(remoteName.length + 1) : base;
}

// worktrees: [{path, branch, locked, prunable, exists, merged, dirty, mtimeMs, isMain, isCurrent}]
// local: [{name, merged}]  remote: [{name, merged}] (name without the remote prefix)
// openPrHeads: Set of branch names, or null when gh is unavailable.
export function planCleanup({
  worktrees,
  local,
  remote,
  base = 'origin/main',
  remoteName = 'origin',
  openPrHeads,
  minAgeMs = 24 * HOUR,
  now = Date.now(),
  isAlive = pidAlive,
}) {
  const baseName = localBaseName(base, remoteName);
  const wtRemove = [];
  const wtKeep = [];
  for (const w of worktrees) {
    const keep = (reason) => wtKeep.push({ path: w.path, branch: w.branch ?? null, reason });
    if (w.isMain) {
      keep('main worktree');
      continue;
    }
    if (w.isCurrent) {
      keep('current worktree');
      continue;
    }
    let unlockFirst = false;
    if (w.locked) {
      const pid = parseLockPid(typeof w.locked === 'string' ? w.locked : '');
      if (pid === null) {
        keep('locked');
        continue;
      }
      if (isAlive(pid)) {
        keep(`locked by live process ${pid}`);
        continue;
      }
      unlockFirst = true;
    }
    if (w.prunable || w.exists === false) {
      wtRemove.push({ path: w.path, branch: w.branch ?? null, unlockFirst, missing: true });
      continue;
    }
    if (!w.merged) {
      keep('unmerged');
      continue;
    }
    if (w.dirty) {
      keep('dirty');
      continue;
    }
    if (now - (w.mtimeMs ?? 0) < minAgeMs) {
      keep('young');
      continue;
    }
    wtRemove.push({ path: w.path, branch: w.branch ?? null, unlockFirst, missing: false });
  }
  const removedPaths = new Set(wtRemove.map((w) => w.path));
  const keptWt = worktrees.filter((w) => !removedPaths.has(w.path));
  const keptBranches = new Set(keptWt.map((w) => w.branch).filter(Boolean));
  const keptAgentIds = new Set(keptWt.map((w) => /^agent-(.+)$/.exec(basename(w.path))?.[1]).filter(Boolean));
  const protectedNames = new Set(['main', 'master', 'HEAD', baseName]);
  const prHeads = openPrHeads ?? new Set();

  const brDelete = [];
  const brKeep = [];
  for (const b of local) {
    const keep = (reason) => brKeep.push({ name: b.name, reason });
    if (protectedNames.has(b.name)) {
      keep('protected');
      continue;
    }
    if (!b.merged) {
      keep('unmerged');
      continue;
    }
    if (keptBranches.has(b.name)) {
      keep('checked out in a kept worktree');
      continue;
    }
    const m = /^worktree-agent-(.+)$/.exec(b.name);
    if (m && keptAgentIds.has(m[1])) {
      keep('branch of a kept worktree');
      continue;
    }
    if (prHeads.has(b.name)) {
      keep('open PR');
      continue;
    }
    brDelete.push(b.name);
  }
  const rmDelete = [];
  const rmKeep = [];
  for (const b of remote) {
    const keep = (reason) => rmKeep.push({ name: b.name, reason });
    if (protectedNames.has(b.name)) {
      keep('protected');
      continue;
    }
    if (!b.merged) {
      keep('unmerged');
      continue;
    }
    if (openPrHeads === null || openPrHeads === undefined) {
      keep('open PRs unknown (gh unavailable)');
      continue;
    }
    if (prHeads.has(b.name)) {
      keep('open PR');
      continue;
    }
    rmDelete.push(b.name);
  }
  return {
    worktrees: { remove: wtRemove, keep: wtKeep },
    localBranches: { delete: brDelete, keep: brKeep },
    remoteBranches: { delete: rmDelete, keep: rmKeep },
  };
}

export function parseArgs(argv) {
  const o = {
    apply: false,
    remote: false,
    base: 'origin/main',
    remoteName: 'origin',
    minAgeHours: 24,
    fetch: true,
    json: false,
  };
  const need = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--remote') o.remote = true;
    else if (a === '--no-fetch') o.fetch = false;
    else if (a === '--json') o.json = true;
    else if (a === '--base') o.base = need(i++, a);
    else if (a === '--remote-name') o.remoteName = need(i++, a);
    else if (a === '--min-age-hours') {
      const n = Number(need(i++, a));
      if (!Number.isFinite(n) || n < 0) throw new Error('--min-age-hours needs a number >= 0');
      o.minAgeHours = n;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

// ---- git plumbing ----

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return {
    ok: r.status === 0,
    out: (r.stdout ?? '').trim(),
    err: ((r.stderr ?? '') + (r.error ? String(r.error) : '')).trim(),
    cmd: `git ${args.join(' ')}`,
  };
}

function mtimeOf(path) {
  const times = [];
  const dotGit = resolve(path, '.git');
  try {
    times.push(statSync(dotGit).mtimeMs);
  } catch {
    /* missing */
  }
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    if (m) times.push(statSync(m[1].trim()).mtimeMs);
  } catch {
    /* .git is a directory or missing */
  }
  return times.length ? Math.max(...times) : 0;
}

function openPrHeads() {
  const r = spawnSync('gh', ['pr', 'list', '--state', 'open', '--json', 'headRefName', '--limit', '200'], {
    encoding: 'utf8',
  });
  if (r.status !== 0)
    return {
      heads: null,
      warn: `gh pr list failed (${(r.stderr || r.error || 'unknown').toString().trim()}); no remote branch will be deleted`,
    };
  try {
    return { heads: new Set(JSON.parse(r.stdout).map((p) => p.headRefName)) };
  } catch {
    return { heads: null, warn: 'gh pr list returned invalid JSON; no remote branch will be deleted' };
  }
}

// "AWM-821 in_progress" for an unmerged worktree's branch, from the board's REST API; '' when unknown or unreachable.
function taskLabel(branch) {
  const id = taskIdFromBranch(branch);
  if (!id) return '';
  const board = (process.env.AWM_MCP_URL || 'http://127.0.0.1:4000/mcp').replace(/\/mcp\/?$/, '');
  const r = spawnSync('curl', ['-sf', '-m', '3', `${board}/api/tasks/${id}`], { encoding: 'utf8' });
  try {
    const t = JSON.parse(r.stdout);
    return `${t.key ?? id} ${t.status}`;
  } catch {
    return id;
  }
}

function gather(opts, failures, warnings) {
  const top = git(['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new Error(`not a git repository: ${top.err}`);
  const cwd = top.out;
  if (opts.fetch) {
    const f = git(['fetch', '--prune', opts.remoteName], cwd);
    if (!f.ok) {
      failures.push({ cmd: f.cmd, error: f.err });
      warnings.push(`fetch failed, using the local view of ${opts.base}`);
    }
  }
  if (!git(['rev-parse', '--verify', '--quiet', `${opts.base}^{commit}`], cwd).ok)
    throw new Error(`base ref not found: ${opts.base}`);
  const wl = git(['worktree', 'list', '--porcelain'], cwd);
  if (!wl.ok) throw new Error(`${wl.cmd} failed: ${wl.err}`);
  const parsed = parseWorktreePorcelain(wl.out);
  const norm = (p) => resolve(p);
  const worktrees = parsed.map((w, i) => {
    const exists = existsSync(w.path);
    const item = {
      ...w,
      isMain: i === 0,
      isCurrent: norm(w.path) === norm(cwd),
      exists,
      merged: false,
      dirty: false,
      mtimeMs: 0,
    };
    if (exists && !item.isMain && !item.isCurrent) {
      item.merged = !!w.head && git(['merge-base', '--is-ancestor', w.head, opts.base], cwd).ok;
      const st = git(['-C', w.path, 'status', '--porcelain'], cwd);
      item.dirty = !st.ok || st.out !== ''; // unreadable status counts as dirty
      item.mtimeMs = mtimeOf(w.path);
    }
    return item;
  });
  const names = (args) => {
    const r = git(args, cwd);
    return r.ok && r.out ? r.out.split('\n') : [];
  };
  const mergedLocal = new Set(
    names(['for-each-ref', '--format=%(refname:short)', `--merged=${opts.base}`, 'refs/heads']),
  );
  const local = names(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).map((name) => ({
    name,
    merged: mergedLocal.has(name),
  }));
  const prefix = `${opts.remoteName}/`;
  const mergedRemote = new Set(
    names(['for-each-ref', '--format=%(refname:short)', `--merged=${opts.base}`, `refs/remotes/${opts.remoteName}`]),
  );
  const remote = names(['for-each-ref', '--format=%(refname:short)', `refs/remotes/${opts.remoteName}`])
    .filter((n) => n.startsWith(prefix) && n !== `${opts.remoteName}/HEAD`)
    .map((n) => ({ name: n.slice(prefix.length), merged: mergedRemote.has(n) }));
  const pr = openPrHeads();
  if (pr.warn) warnings.push(pr.warn);
  return { cwd, worktrees, local, remote, openPrHeads: pr.heads };
}

function apply(plan, opts, cwd, failures) {
  const result = { worktreesRemoved: [], localDeleted: [], remoteDeleted: [] };
  const run = (args) => {
    const r = git(args, cwd);
    if (!r.ok) failures.push({ cmd: r.cmd, error: r.err });
    return r.ok;
  };
  for (const w of plan.worktrees.remove) {
    if (w.unlockFirst) run(['worktree', 'unlock', w.path]);
    if (w.missing) {
      result.worktreesRemoved.push(w.path);
      continue;
    } // dropped by prune below
    if (run(['worktree', 'remove', w.path])) result.worktreesRemoved.push(w.path);
  }
  run(['worktree', 'prune']);
  for (const b of plan.localBranches.delete) if (run(['branch', '-D', b])) result.localDeleted.push(b);
  if (opts.remote) {
    const list = plan.remoteBranches.delete;
    for (let i = 0; i < list.length; i += BATCH) {
      const batch = list.slice(i, i + BATCH);
      if (run(['push', opts.remoteName, '--delete', ...batch])) result.remoteDeleted.push(...batch);
      else for (const b of batch) if (run(['push', opts.remoteName, '--delete', b])) result.remoteDeleted.push(b); // one stale ref must not block the rest
    }
  }
  return result;
}

function printPlan(plan, opts) {
  const p = (s = '') => console.log(s);
  const sect = (title, rows) => {
    p(`${title} (${rows.length})`);
    for (const r of rows) p(`  ${r}`);
  };
  p(`[cleanup-worktrees] base ${opts.base}, min age ${opts.minAgeHours} h, ${opts.apply ? 'APPLY' : 'dry run'}`);
  sect(
    'Worktrees to remove',
    plan.worktrees.remove.map(
      (w) =>
        `${w.path}${w.branch ? ` [${w.branch}]` : ''}${w.missing ? ' (folder missing)' : ''}${w.unlockFirst ? ' (stale lock)' : ''}`,
    ),
  );
  sect(
    'Worktrees kept',
    plan.worktrees.keep.map((w) => {
      const task = w.reason === 'unmerged' ? taskLabel(w.branch) : '';
      return `${w.path}${w.branch ? ` [${w.branch}]` : ''}: ${w.reason}${task ? ` (${task})` : ''}`;
    }),
  );
  sect('Local branches to delete', plan.localBranches.delete);
  sect(
    'Local branches kept',
    plan.localBranches.keep.map((b) => `${b.name}: ${b.reason}`),
  );
  sect(`Remote branches to delete (${opts.remoteName})`, plan.remoteBranches.delete);
  sect(
    'Remote branches kept',
    plan.remoteBranches.keep.map((b) => `${b.name}: ${b.reason}`),
  );
  if (!opts.apply) p('\nNothing changed. Run with --apply to remove the worktrees and local branches.');
  if (plan.remoteBranches.delete.length && !opts.remote)
    p('Remote branches are only listed: --apply --remote deletes them.');
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[cleanup-worktrees] ${e.message}`);
    process.exit(2);
  }
  const failures = [];
  const warnings = [];
  let data;
  try {
    data = gather(opts, failures, warnings);
  } catch (e) {
    console.error(`[cleanup-worktrees] ERROR: ${e.message}`);
    process.exit(1);
  }
  const plan = planCleanup({
    worktrees: data.worktrees,
    local: data.local,
    remote: data.remote,
    base: opts.base,
    remoteName: opts.remoteName,
    openPrHeads: data.openPrHeads,
    minAgeMs: opts.minAgeHours * HOUR,
  });
  const result = opts.apply ? apply(plan, opts, data.cwd, failures) : null;
  if (opts.json)
    console.log(
      JSON.stringify(
        { base: opts.base, applied: opts.apply, remote: opts.remote, plan, result, warnings, failures },
        null,
        2,
      ),
    );
  else {
    for (const w of warnings) console.error(`[cleanup-worktrees] warning: ${w}`);
    printPlan(plan, opts);
    if (result)
      console.log(
        `\nRemoved ${result.worktreesRemoved.length} worktrees, deleted ${result.localDeleted.length} local and ${result.remoteDeleted.length} remote branches.`,
      );
    for (const f of failures) console.error(`[cleanup-worktrees] FAILED: ${f.cmd}: ${f.error}`);
  }
  process.exit(failures.length ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
