#!/usr/bin/env node
// AWM statusline segment: `AWM ▸ <task> · <done>/<total> · ?<questions> · stale in <m> min`.
// Run by Claude Code as (part of) the statusLine command (`awm init --statusline` writes it, or call it from your
// own statusline script). Reads the statusLine JSON on stdin, takes agentId/taskId from the session state the
// hooks keep (capture-state.mjs) and the task from GET /api/tasks/:id.
//
// NOT a hook: it does not go through main() (the dedupe there would swallow frequent runs). It must be fast and
// never print an error: any failure gives empty output and exit 0. The task is cached for 10 s per session in
// $AWM_HOME/statusline/<session>.json; the stale countdown is recomputed on every run.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ApiError, api, loadState, readStdin } from '../hooks/scripts/lib.mjs';
import { formatSegment } from './format.mjs';

const CACHE_TTL_MS = 10 * 1000;
const API_TIMEOUT_MS = 800;

const cacheDir = () => join(process.env.AWM_HOME || join(homedir(), '.awm'), 'statusline');
const cacheFile = (sessionId) =>
  join(cacheDir(), `${String(sessionId).replace(/[^A-Za-z0-9_.-]/g, '_') || 'unknown'}.json`);

/** The cached entry when it is fresh and for `taskId`, else null. */
function readCache(sessionId, taskId, now) {
  try {
    const c = JSON.parse(readFileSync(cacheFile(sessionId), 'utf8'));
    if (!c || typeof c.fetchedAt !== 'number' || c.fetchedAt > now || now - c.fetchedAt >= CACHE_TTL_MS) return null;
    if ((c.taskId ?? null) !== (taskId ?? null)) return null;
    return c;
  } catch {
    return null;
  }
}

function writeCache(sessionId, entry) {
  try {
    mkdirSync(cacheDir(), { recursive: true });
    const file = cacheFile(sessionId);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(entry));
    renameSync(tmp, file);
  } catch {
    // a missing cache only costs a request
  }
}

/** The fields the segment needs; the rest of the REST task is dropped. */
function reduceTask(t) {
  const a = t.assignedAgent;
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    subtaskCounts: t.subtaskCounts,
    openQuestions: t.openQuestions,
    assignedAgent: a ? { id: a.id, name: a.name, lastSeenAt: a.lastSeenAt, staleAt: a.staleAt ?? null } : null,
  };
}

async function run() {
  const input = await readStdin();
  const sessionId = input.session_id;
  if (!sessionId) return '';
  const state = loadState(sessionId);
  if (!state.agentId) return '';
  const taskId = state.taskId || null;
  const now = Date.now();

  let entry = readCache(sessionId, taskId, now);
  if (!entry) {
    entry = { fetchedAt: now, taskId, task: null, down: false };
    if (taskId) {
      try {
        const t = await api(`/api/tasks/${encodeURIComponent(taskId)}?activityLimit=0`, { timeoutMs: API_TIMEOUT_MS });
        entry.task = t && typeof t === 'object' ? reduceTask(t) : null;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) entry.task = null;
        else entry.down = true; // network error, timeout, 401, 5xx
      }
    }
    writeCache(sessionId, entry);
  }
  if (entry.down) return '';
  return formatSegment({
    task: entry.task,
    agentId: state.agentId,
    now: Date.now(),
    ascii: process.env.AWM_STATUSLINE_ASCII === '1',
  });
}

try {
  const line = await run();
  if (line) process.stdout.write(`${line}\n`);
} catch {
  // never print an error
}
process.exitCode = 0;
