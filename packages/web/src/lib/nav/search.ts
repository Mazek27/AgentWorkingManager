import {
  SEARCH_MARK_END,
  SEARCH_MARK_START,
  STATUSES,
  type ProjectWithCounts,
  type SearchHit,
  type SearchKind,
  type Status,
} from '@awm/shared';
import { projectHref, taskPath } from './hrefs';
import { statusLabel } from '@/lib/tasks/status';

/**
 * Command palette helpers: highlight marks, result groups, hrefs and the keyboard cursor. The search
 * itself is `GET /api/search` (CONTRACT "Search").
 */

/** One run of text in a hit title / snippet; `mark` = a matched term. */
export interface MarkedPart {
  text: string;
  mark: boolean;
}

/** Splits a `SearchHit` title / snippet at the `SEARCH_MARK_START` / `SEARCH_MARK_END` control characters. */
export function splitMarks(text: string): MarkedPart[] {
  const parts: MarkedPart[] = [];
  let mark = false;
  let current = '';
  for (const ch of text) {
    if (ch === SEARCH_MARK_START || ch === SEARCH_MARK_END) {
      if (current) parts.push({ text: current, mark });
      current = '';
      mark = ch === SEARCH_MARK_START;
    } else {
      current += ch;
    }
  }
  if (current) parts.push({ text: current, mark });
  return parts;
}

/** The text without marks (aria labels, the copied title). */
export const plainText = (text: string) => splitMarks(text).map((p) => p.text).join('');

/** Group headings, in display order (the server ranks within the whole list; the palette groups by kind). */
export const KIND_LABELS: Record<SearchKind, string> = {
  task: 'Tasks',
  handoff: 'Handoffs',
  subtask: 'Subtasks',
  note: 'Note entries',
  message: 'Messages',
  project_notes: 'Project notes',
  decision: 'Decisions',
  document: 'Documents',
  comment: 'Comments',
  field: 'Fields',
};
const KIND_ORDER = Object.keys(KIND_LABELS) as SearchKind[];

/** Where a hit opens: the task page for task-bound hits, the project's Notes tab (which holds the decision log) for messages, project notes and decisions. */
export function hitHref(hit: SearchHit): string {
  if (hit.taskId) return `${taskPath(hit.projectId, hit.taskId)}${hit.kind === 'comment' ? `#comment-${hit.id}` : ''}`;
  return `${projectHref(hit.projectId)}/notes`;
}

/** A row of the palette: a project (matched by name on the client) or a search hit. */
export type PaletteItem = { type: 'project'; key: string; project: ProjectWithCounts } | { type: 'hit'; key: string; hit: SearchHit };

export interface PaletteGroup {
  label: string;
  items: PaletteItem[];
}

/** Max projects listed above the hits. */
export const PALETTE_PROJECTS_MAX = 5;

/** Projects whose name contains every word of `q` (case- and diacritics-insensitive); all of them for an empty `q`. */
export function matchProjects(projects: readonly ProjectWithCounts[], q: string, max = PALETTE_PROJECTS_MAX): ProjectWithCounts[] {
  const fold = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  const words = fold(q).split(/\s+/).filter(Boolean);
  return projects.filter((p) => words.every((w) => fold(p.name).includes(w))).slice(0, max);
}

/** The groups of the palette: matching projects first, then the hits grouped by kind (rank order kept inside). */
export function paletteGroups(projects: readonly ProjectWithCounts[], hits: readonly SearchHit[]): PaletteGroup[] {
  const groups: PaletteGroup[] = [];
  if (projects.length) {
    groups.push({ label: 'Projects', items: projects.map((p) => ({ type: 'project', key: `project:${p.id}`, project: p })) });
  }
  for (const kind of KIND_ORDER) {
    const items = hits.filter((h) => h.kind === kind).map((hit): PaletteItem => ({ type: 'hit', key: `${hit.kind}:${hit.id}`, hit }));
    if (items.length) groups.push({ label: KIND_LABELS[kind], items });
  }
  return groups;
}

/** Where a palette item opens. */
export const itemHref = (item: PaletteItem) => (item.type === 'project' ? projectHref(item.project.id) : hitHref(item.hit));

/** The task an item acts on (task actions need one): the hit's task, else none. */
export function itemTask(item: PaletteItem | undefined): { taskId: string; projectId: string; title: string } | null {
  if (item?.type !== 'hit' || !item.hit.taskId) return null;
  return { taskId: item.hit.taskId, projectId: item.hit.projectId, title: item.hit.taskTitle ?? plainText(item.hit.title) };
}

/** Moves the cursor by `delta` within `count` items, clamped (no wrap); -1 = nothing to select. */
export function moveCursor(index: number, count: number, delta: number): number {
  if (count === 0) return -1;
  return Math.min(Math.max(index + delta, 0), count - 1);
}

/** An action of the palette's task view (the selected hit's task). */
export type TaskAction =
  | { key: string; kind: 'open'; label: string }
  | { key: string; kind: 'copy-id'; label: string }
  | { key: string; kind: 'status'; label: string; status: Status; current: boolean }
  | { key: string; kind: 'milestone'; label: string; milestoneId: string | null; current: boolean }
  | { key: string; kind: 'label'; label: string; labelId: string; on: boolean };

export interface TaskActionContext {
  task: { status: Status; milestoneId: string | null; labels: readonly { id: string }[] };
  milestones: readonly { id: string; name: string }[];
  labels: readonly { id: string; name: string }[];
  /** Offer `in_review` (the project has the review gate, or the task is in review). */
  showReview: boolean;
}

/** The task view's actions: open, copy id, every status, every milestone (+ none), toggle every label. */
export function taskActions({ task, milestones, labels, showReview }: TaskActionContext): TaskAction[] {
  const on = new Set(task.labels.map((l) => l.id));
  return [
    { key: 'open', kind: 'open', label: 'Open task' },
    { key: 'copy-id', kind: 'copy-id', label: 'Copy task id' },
    ...STATUSES.filter((s) => s !== 'in_review' || showReview || task.status === 'in_review').map(
      (s): TaskAction => ({ key: `status:${s}`, kind: 'status', label: `Status: ${statusLabel(s)}`, status: s, current: task.status === s }),
    ),
    ...milestones.map(
      (m): TaskAction => ({ key: `milestone:${m.id}`, kind: 'milestone', label: `Milestone: ${m.name}`, milestoneId: m.id, current: task.milestoneId === m.id }),
    ),
    ...(task.milestoneId ? [{ key: 'milestone:none', kind: 'milestone', label: 'Milestone: none', milestoneId: null, current: false } as const] : []),
    ...labels.map((l): TaskAction => ({ key: `label:${l.id}`, kind: 'label', label: `Label: ${l.name}`, labelId: l.id, on: on.has(l.id) })),
  ];
}

/** Actions whose label contains every word of `q` (case-insensitive). */
export function filterActions(actions: readonly TaskAction[], q: string): TaskAction[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return actions.filter((a) => words.every((w) => a.label.toLowerCase().includes(w)));
}

/** The label ids after toggling `labelId` on a task. */
export function toggleLabel(current: readonly { id: string }[], labelId: string): string[] {
  const ids = current.map((l) => l.id);
  return ids.includes(labelId) ? ids.filter((id) => id !== labelId) : [...ids, labelId];
}
