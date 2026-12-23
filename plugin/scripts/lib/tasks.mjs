// Pure logic of awm-tasks.mjs: the counts summary and the filtered rows of a task list (`view=card` items).
// Both outputs stay under ~2000 characters at the default limits.

export const DEFAULT_LIMIT = 20;
const TOP = 8;
const STATUSES = ['todo', 'in_progress', 'blocked', 'in_review', 'done'];

/** `text` on one line, cut to `max` characters. */
const cut = (text, max) => {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/** `name: a 3, b 2, +k more (n tasks)`; `order` fixes the order, else the largest groups come first. */
function group(name, tasks, keyOf, order) {
  const counts = new Map();
  for (const t of tasks) {
    const key = keyOf(t);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const rows = [...counts].sort(order ? (a, b) => order.indexOf(a[0]) - order.indexOf(b[0]) : (a, b) => b[1] - a[1]);
  const parts = rows.slice(0, TOP).map(([key, n]) => `${cut(key, 30)} ${n}`);
  const rest = rows.slice(TOP);
  if (rest.length) parts.push(`+${rest.length} more (${rest.reduce((sum, [, n]) => sum + n, 0)} tasks)`);
  return `${name}: ${parts.join(', ') || '-'}`;
}

const header = (project, archived) =>
  `project ${cut(project.name, 40)} (done included; archived ${archived ? 'included' : 'excluded, use --archived'})`;

export function renderCounts(project, tasks, milestones, { archived = false } = {}) {
  const names = new Map(milestones.map((m) => [m.id, m.name]));
  return [
    header(project, archived),
    `total: ${tasks.length}`,
    group('status', tasks, (t) => t.status, STATUSES),
    group('priority', tasks, (t) => t.priority || 'none', ['p0', 'p1', 'p2', 'p3', 'none']),
    group('milestone', tasks, (t) => (t.milestoneId ? names.get(t.milestoneId) || t.milestoneId : 'none')),
    group('assignee', tasks, (t) => t.assignedAgent?.name || 'none'),
  ].join('\n');
}

/** Tasks of `assignee`: an agent name (case-insensitive) or id, or `none` for unassigned ones. */
export function byAssignee(tasks, assignee) {
  if (assignee === undefined) return tasks;
  const want = assignee.toLowerCase();
  if (want === 'none') return tasks.filter((t) => !t.assignedAgent);
  return tasks.filter((t) => t.assignedAgent?.id === assignee || t.assignedAgent?.name?.toLowerCase() === want);
}

export function renderList(project, tasks, { limit = DEFAULT_LIMIT, archived = false } = {}) {
  const rows = tasks
    .slice(0, limit)
    .map((t) =>
      [t.key || t.id, t.status, t.priority || '-', cut(t.assignedAgent?.name || '-', 16), cut(t.title, 45)].join(' | '),
    );
  return [header(project, archived), `shown ${rows.length} of ${tasks.length}`, ...rows].join('\n');
}
