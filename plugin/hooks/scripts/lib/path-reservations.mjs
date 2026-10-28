// Advisory path reservations on the plugin side: the project's reservations of open tasks (GET
// /api/projects/:id/paths; a 404 on older servers or any failure -> []), the session-start section and the match used
// by the path-guard hook. Everything fails open: nothing here throws into a hook.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { api, safeName, stateDir } from '../lib.mjs';
import { pathMatchesPattern } from './path-patterns.mjs';

export const MAX_RESERVATION_ENTRIES = 15;
export const RESERVATION_CACHE_MS = 60 * 1000;

/** The project's reservations of open tasks; [] on any failure. */
export async function fetchReservations(projectId) {
  if (!projectId) return [];
  try {
    const list = await api(`/api/projects/${encodeURIComponent(projectId)}/paths`);
    return Array.isArray(list) ? list.filter((r) => r && typeof r.pattern === 'string') : [];
  } catch {
    return [];
  }
}

/** Reservations of tasks other than `ownTaskId`. */
export const otherReservations = (list, ownTaskId) => list.filter((r) => !ownTaskId || r.taskId !== ownTaskId);

/**
 * `Reserved paths of other open tasks (advisory; coordinate before editing them): AWM-12 a/**, b; AWM-14 c` (patterns
 * grouped per task, at most `max` patterns, then `(+N more)`); '' when there are none.
 */
export function reservationsLine(list, ownTaskId, max = MAX_RESERVATION_ENTRIES) {
  const others = otherReservations(list, ownTaskId);
  if (others.length === 0) return '';
  const groups = new Map();
  for (const r of others.slice(0, max)) {
    const key = r.taskKey || r.taskId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r.pattern);
  }
  const text = [...groups].map(([key, patterns]) => `${key} ${patterns.join(', ')}`).join('; ');
  const more = others.length > max ? ` (+${others.length - max} more)` : '';
  return `Reserved paths of other open tasks (advisory; coordinate before editing them): ${text}${more}`;
}

/** First reservation of another task that covers `relPath`, or null. */
export function findConflict(relPath, list, ownTaskId) {
  return otherReservations(list, ownTaskId).find((r) => pathMatchesPattern(relPath, r.pattern)) || null;
}

/** `file` relative to the git toplevel of `cwd` (else `cwd`), `/`-separated; null when it lies outside. */
export function repoRelativePath(file, cwd) {
  if (typeof file !== 'string' || file === '') return null;
  let root = cwd || process.cwd();
  try {
    const top = execFileSync('git', ['-C', String(root), 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (top) root = top;
  } catch {
    // not a git checkout: relative to cwd
  }
  const rel = isAbsolute(file) ? relative(root, file) : file;
  const norm = rel.replace(/\\/g, '/');
  if (norm === '' || norm === '..' || norm.startsWith('../') || isAbsolute(norm) || /^[A-Za-z]:/.test(norm))
    return null;
  return norm;
}

const cacheFile = (sessionId) => join(stateDir(), `${safeName(sessionId)}.paths.json`);

/** Reservations from a per-session cache younger than RESERVATION_CACHE_MS, else fetched and cached. */
export async function cachedReservations(sessionId, projectId, now = Date.now()) {
  if (!projectId) return [];
  if (sessionId) {
    try {
      const c = JSON.parse(readFileSync(cacheFile(sessionId), 'utf8'));
      if (c && c.projectId === projectId && now - c.at < RESERVATION_CACHE_MS && Array.isArray(c.items)) return c.items;
    } catch {
      // no cache
    }
  }
  const items = await fetchReservations(projectId);
  if (sessionId) {
    try {
      mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
      const file = cacheFile(sessionId);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ at: now, projectId, items }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      // cache is optional
    }
  }
  return items;
}
