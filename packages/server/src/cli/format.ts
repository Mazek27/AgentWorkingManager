import type { ProjectWithCounts, TaskDetail, TaskWithCounts } from '@awm/shared';

/** Output is ASCII only (Windows consoles). */

export const SHORT_ID_LENGTH = 8;
/** Width of the task key column (`AWM-12`); longer keys push the line right. */
export const KEY_COLUMN = 8;
export const DEFAULT_COLUMNS = 100;
const CLI_NOTE_ENTRIES = 5;

export const shortId = (id: string): string => id.slice(0, SHORT_ID_LENGTH);

/** Cuts `text` to `max` chars, ending in `...` when cut. */
export function truncate(text: string, max: number): string {
  if (max <= 3) return text.slice(0, Math.max(0, max));
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export const agentLabel = (task: Pick<TaskWithCounts, 'assignedAgent'>): string =>
  task.assignedAgent ? `@${task.assignedAgent.name}` : '-';

/** `[<key>]  <id8>  <status>  <done>/<total>  <@agent|->  <title>` (the key column only when the task has one), the agent padded to `agentWidth`, the title cut to fit `columns`. */
export function taskLine(task: TaskWithCounts, columns = DEFAULT_COLUMNS, agentWidth = 0): string {
  const counts = `${task.subtaskCounts.done}/${task.subtaskCounts.total}`;
  const agent = agentLabel(task).padEnd(agentWidth);
  const flags = [
    task.orphaned ? 'orphaned' : '',
    task.isReady ? '' : 'waiting',
    task.openQuestions > 0 ? 'question' : '',
  ]
    .filter(Boolean)
    .map((f) => `[${f}]`)
    .join(' ');
  const key = task.key ? `${task.key.padEnd(KEY_COLUMN)}  ` : '';
  const head = `${key}${shortId(task.id).padEnd(SHORT_ID_LENGTH)}  ${task.status.padEnd(11)}  ${counts.padStart(5)}  ${agent}  ${flags ? `${flags} ` : ''}`;
  return head + truncate(oneLine(task.title), Math.max(20, columns - head.length - 1));
}

/** Counts in prompt order; zero parts omitted. */
export function statusLine(project: Pick<ProjectWithCounts, 'name' | 'taskCounts'>): string {
  const c = project.taskCounts;
  const parts = [
    c.in_progress ? `${c.in_progress} doing` : '',
    c.in_review ? `${c.in_review} in review` : '',
    c.todo ? `${c.todo} todo` : '',
    c.blocked ? `${c.blocked} blocked` : '',
  ].filter(Boolean);
  return `awm ${project.name}: ${parts.length ? parts.join(', ') : 'idle'}`;
}

const SUBTASK_MARK: Record<string, string> = { todo: ' ', in_progress: '~', done: 'x', blocked: '!' };

/** Multi-line human view of one task for `awm task show`. */
export function taskDetailText(task: TaskDetail): string {
  const lines = [
    `${task.key ? `${task.key}  ` : ''}${task.id}  ${task.status}  ${oneLine(task.title)}`,
    `assignee: ${task.assignedAgent ? task.assignedAgent.name : '-'}${task.orphaned ? ' (orphaned)' : ''}`,
    `subtasks: ${task.subtaskCounts.done}/${task.subtaskCounts.total} done`,
  ];
  if (task.archivedAt) lines.push(`archived: ${task.archivedAt}`);
  if (task.blockedByTasks.length) {
    lines.push(
      `blocked by: ${task.blockedByTasks.map((t) => `${t.key ?? shortId(t.id)} (${t.status}) ${oneLine(t.title)}`).join('; ')}`,
    );
  }
  if (task.openQuestions > 0) lines.push(`open questions: ${task.openQuestions}`);
  if (task.description) lines.push('', task.description.trim());
  if (task.subtasks.length) {
    lines.push('', 'Subtasks:');
    for (const s of task.subtasks) lines.push(`  [${SUBTASK_MARK[s.status] ?? '?'}] ${s.id}  ${oneLine(s.title)}`);
  }
  if (task.notes) lines.push('', 'Notes:', task.notes.trim());
  // `?? []`: the CLI may talk to an older running server whose TaskDetail has no noteEntries.
  const shown = (task.noteEntries ?? []).slice(-CLI_NOTE_ENTRIES);
  if (shown.length) {
    lines.push(
      '',
      task.noteEntriesTotal > shown.length
        ? `Note entries (newest ${shown.length} of ${task.noteEntriesTotal}):`
        : 'Note entries:',
    );
    for (const e of shown) lines.push(`  [${e.createdAt}] ${e.agentName ?? 'human'}: ${oneLine(e.body)}`);
  }
  if (task.summary) {
    lines.push('', `Handoff: ${task.summary.changed}`);
    if (task.summary.remaining) lines.push(`Remaining: ${task.summary.remaining}`);
  }
  return `${lines.join('\n')}\n`;
}
