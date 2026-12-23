/**
 * Pure helpers of the Projects page (`/`): the header subline and the project card's counts row.
 */
import type { Project, Status } from '@awm/shared';
import { STATUS_ORDER } from '@/lib/tasks/status';

/** `1 project` / `3 projects`. */
function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Header subline: `3 projects · 2 agents live · 3 questions waiting` (singulars at 1). */
export function projectsSubline(counts: { projects: number; agentsLive: number; questionsWaiting: number }): string {
  return [
    plural(counts.projects, 'project'),
    `${plural(counts.agentsLive, 'agent')} live`,
    `${plural(counts.questionsWaiting, 'question')} waiting`,
  ].join(' · ');
}

/** Lowercase status words of the counts row (`2 in progress`), unlike the capitalised `statusLabel`. */
const COUNT_LABELS: Record<Status, string> = {
  todo: 'to do',
  in_progress: 'in progress',
  in_review: 'in review',
  blocked: 'blocked',
  done: 'done',
};

/** Card counts row: `['3 to do', '2 in progress', '1 blocked', '2 done']`, zero / missing counts skipped (board order). */
export function taskCountsRow(counts: Partial<Record<Status, number>>): string[] {
  return STATUS_ORDER.filter((s) => (counts[s] ?? 0) > 0).map((s) => `${counts[s]} ${COUNT_LABELS[s]}`);
}

/** Orphaned (agent went stale) open tasks per project id, for the `N orphaned` chip of the project card; projects without any are absent. */
export function orphanedByProject(
  tasks: ReadonlyArray<{ projectId: string; orphaned: boolean; status: Status }>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of tasks) {
    if (!t.orphaned || t.status === 'done') continue;
    out.set(t.projectId, (out.get(t.projectId) ?? 0) + 1);
  }
  return out;
}

/** Owner-away mode (CONTRACT "Owner away"): set and not expired; computed on read, nothing fires at expiry. */
export function ownerAwayActive(project: Pick<Project, 'ownerAway'>, now: number): boolean {
  const away = project.ownerAway;
  return !!away && (away.until === null || Date.parse(away.until) > now);
}
