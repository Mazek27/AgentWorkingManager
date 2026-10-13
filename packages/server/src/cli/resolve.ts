import path from 'node:path';
import { parseTaskKey, projectRoots, type ProjectWithCounts, type TaskDetail, type TaskWithCounts } from '@awm/shared';
import { type Api, type CliContext, CliError } from './client.js';

/** Length of server-generated ids (`nanoid(12)`); a ref this long is looked up directly. */
export const FULL_ID_LENGTH = 12;
/** Shortest accepted task id prefix. */
export const MIN_PREFIX_LENGTH = 4;
const AMBIGUOUS_LIST_MAX = 5;

/** Same rule as the plugin's `normalizePath`: `\` -> `/`, no trailing slash, lowercase on Windows. */
export function normalizePath(p: string, platform: NodeJS.Platform = process.platform): string {
  let s = p.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(s) || platform === 'win32') s = s.toLowerCase();
  return s;
}

/** Whether `root` is `dir` or one of its ancestors (both normalised). */
function isAncestorOrSelf(root: string, dir: string): boolean {
  return root !== '' && (dir === root || dir.startsWith(root.endsWith('/') ? root : `${root}/`));
}

/**
 * Picks the project for this command: `--project` / `AWM_PROJECT` (id, or name case-insensitive), else the
 * project with a root (`rootPath` or one of `rootPaths`) that is the longest ancestor of (or equal to) cwd, else the
 * one named like cwd's folder.
 * Never creates a project.
 */
export async function resolveProject(ctx: CliContext, api: Api, opt?: string): Promise<ProjectWithCounts> {
  const projects = await api.call<ProjectWithCounts[]>({ path: '/api/projects' });
  const found = pickProject(projects, ctx, opt);
  if (found) return found;
  const known = projects.map((p) => p.name).join(', ') || '(none)';
  const wanted = (opt ?? ctx.env.AWM_PROJECT ?? '').trim();
  if (wanted) throw new CliError(`Unknown AWM project "${wanted}". Known: ${known}`);
  throw new CliError(`No AWM project for ${ctx.cwd}; pass --project <name>. Known: ${known}`);
}

/** Pure part of `resolveProject` (undefined when nothing matches). */
export function pickProject(projects: ProjectWithCounts[], ctx: Pick<CliContext, 'cwd' | 'env' | 'platform'>, opt?: string): ProjectWithCounts | undefined {
  const wanted = (opt ?? ctx.env.AWM_PROJECT ?? '').trim();
  if (wanted) {
    const lower = wanted.toLowerCase();
    return projects.find((p) => p.id === wanted) ?? projects.find((p) => p.name.toLowerCase() === lower);
  }
  const cwd = normalizePath(ctx.cwd, ctx.platform);
  let best: ProjectWithCounts | undefined;
  let bestLen = -1;
  for (const p of projects) {
    for (const r of projectRoots(p)) {
      const root = normalizePath(r, ctx.platform);
      if (isAncestorOrSelf(root, cwd) && root.length > bestLen) {
        best = p;
        bestLen = root.length;
      }
    }
  }
  if (best) return best;
  const folder = path.basename(ctx.cwd.replace(/[\\/]+$/, '')).toLowerCase();
  return folder ? projects.find((p) => p.name.toLowerCase() === folder) : undefined;
}

/**
 * Resolves a task reference: a task key (`AWM-12`, any case; CONTRACT "Task keys") or a full id is fetched directly
 * (any project); a shorter one is a prefix (at least MIN_PREFIX_LENGTH chars) matched over the project's tasks,
 * archived ones included.
 */
export async function resolveTask(
  api: Api,
  ref: string,
  project: () => Promise<ProjectWithCounts>,
): Promise<TaskWithCounts | TaskDetail> {
  const id = ref.trim();
  if (id.length >= FULL_ID_LENGTH || parseTaskKey(id)) return api.call<TaskDetail>({ path: `/api/tasks/${encodeURIComponent(id)}` });
  if (id.length < MIN_PREFIX_LENGTH) {
    throw new CliError(`Task id "${id}" is too short: need at least ${MIN_PREFIX_LENGTH} characters`);
  }
  const p = await project();
  const tasks = await api.call<TaskWithCounts[]>({ path: `/api/projects/${p.id}/tasks?includeArchived=true` });
  const hits = tasks.filter((t) => t.id.startsWith(id));
  if (hits.length === 1) return hits[0]!;
  if (hits.length === 0) throw new CliError(`Task not found: no task id in project ${p.name} starts with "${id}"`);
  const listed = hits
    .slice(0, AMBIGUOUS_LIST_MAX)
    .map((t) => t.id)
    .join(', ');
  throw new CliError(`Ambiguous id "${id}": ${listed}${hits.length > AMBIGUOUS_LIST_MAX ? ` (+${hits.length - AMBIGUOUS_LIST_MAX} more)` : ''}`);
}
