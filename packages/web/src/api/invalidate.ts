import type { ServerEvent, Status } from '@awm/shared';
import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';
import { keys, taskListPrefixes, taskRowPrefixes } from './keys';

/**
 * The task-list families that carry full task rows (`TaskWithCounts`: key, subtask counts, open questions): the full
 * and filtered lists, the paged lists, the sprint-planning panels and the expanded milestone rows. The index, the
 * relations and the time-travel boards are left out (they hold no such row fields).
 */
const fullRowPrefixes = (projectId: string) => [
  keys.tasks(projectId),
  keys.taskPagesOf(projectId),
  keys.sprintPlansOf(projectId),
  keys.milestoneTasksOf(projectId),
];

const TASK_PAGES_ROOT = keys.taskPagesOf('')[0];

/** The status of a keys.taskPagesWithStatus target; null for a real query key. */
function targetStatus(key: QueryKey): Status | null {
  const target = key[0] === TASK_PAGES_ROOT && key.length === 3 ? key[2] : null;
  return target && typeof target === 'object' && 'withStatus' in target
    ? (target as { withStatus: Status }).withStatus
    : null;
}

/** A paged list whose status filter lets in a task of one of `statuses` (no status filter = every status). */
const holdsAnyOf = (statuses: ReadonlySet<Status>) => (query: Query) => {
  const params = query.queryKey[2] as { status?: readonly Status[] } | undefined;
  return !params?.status?.length || params.status.some((s) => statuses.has(s));
};

/**
 * Invalidates keys (keysForEvent output): real keys as they are; the taskPagesWithStatus targets of one project as one
 * predicate over its paged lists, so a list that holds several of the statuses (the List tab) refetches once.
 */
function invalidateKeys(qc: QueryClient, queryKeys: readonly QueryKey[]): void {
  const columns = new Map<string, Set<Status>>();
  for (const queryKey of queryKeys) {
    const status = targetStatus(queryKey);
    if (!status) {
      void qc.invalidateQueries({ queryKey });
      continue;
    }
    const projectId = String(queryKey[1]);
    const statuses = columns.get(projectId) ?? new Set<Status>();
    statuses.add(status);
    columns.set(projectId, statuses);
  }
  for (const [projectId, statuses] of columns) {
    void qc.invalidateQueries({ queryKey: keys.taskPagesOf(projectId), predicate: holdsAnyOf(statuses) });
  }
}

/**
 * Maps a server event to the query keys it invalidates (see docs/CONTRACT.md). Each event names only the families it
 * changes (every family has its own root in keys.ts), so one task.changed does not refetch every list shape twice
 * and a heartbeat does not refetch the board. Pure, so the live stream can collect the keys of many events and
 * invalidate each one once (createInvalidationBatcher).
 */
export function keysForEvent(ev: ServerEvent): QueryKey[] {
  const out: QueryKey[] = [];
  const inv = (queryKey: QueryKey) => void out.push(queryKey);
  switch (ev.type) {
    case 'project.changed':
      inv(keys.projects());
      inv(keys.project(ev.projectId));
      inv(keys.overview());
      // A project key change renames every task key on full rows (the index, relations and time travel have no key).
      for (const prefix of fullRowPrefixes(ev.projectId)) inv(prefix);
      // The digest notice (webhook deleted) is emitted as project.changed.
      inv(keys.digestNotice(ev.projectId));
      // Visibility and members change with project.changed (CONTRACT "Project access").
      inv(keys.projectAccess(ev.projectId));
      inv(keys.projectCounts(ev.projectId));
      inv(keys.memberships());
      break;
    case 'project.deleted':
      // Not keys.project(id): refetching it would 404 under the page that is being left.
      inv(keys.projects());
      inv(keys.overview());
      inv(keys.memberships());
      inv(keys.agents());
      inv(keys.agentsWithRemoved());
      // Its inbox rows vanish without a notification.changed.
      inv(keys.notifications());
      break;
    case 'task.changed': {
      inv(keys.projects());
      // Every list shape: rows, index (status / counts / orphaned), relations (link / unlink emit task.changed),
      // time travel (difference to now), sprint-planning panels and milestone rows. A task-service event names the
      // task's status (and the one it left, `from`): of the paged lists only those that can hold these statuses refetch
      // (one Board column, two on a move), not every column; without a status, every paged list.
      const statuses = ev.status ? [ev.status, ...(ev.from && ev.from !== ev.status ? [ev.from] : [])] : null;
      for (const prefix of taskListPrefixes(ev.projectId)) {
        if (statuses && prefix[0] === TASK_PAGES_ROOT)
          for (const s of statuses) inv(keys.taskPagesWithStatus(ev.projectId, s));
        else inv(prefix);
      }
      if (ev.taskId) inv(keys.task(ev.taskId));
      // Status / milestone changes move the milestones' task counts (list + page) and their forecasts.
      inv(keys.milestones(ev.projectId));
      inv(keys.milestoneForecastsOf(ev.projectId));
      // Status / sprint / estimate changes move the sprints' stats.
      inv(keys.sprints(ev.projectId));
      // The task page's own decisions show its title; the project-wide log refetches on decision.changed (the server
      // emits it when a task with decisions is renamed), so not every task change refetches the log.
      if (ev.taskId) inv(keys.decisionsFor(ev.projectId, ev.taskId));
      // Label changes on tasks (and label renames / deletes) move the labels' task counts.
      inv(keys.labels(ev.projectId));
      // A task's own app type moves the app types' task counts.
      inv(keys.appTypes(ev.projectId));
      // Notes may have been replaced (a new history entry); only fetched while a History panel is open.
      if (ev.taskId) inv(keys.noteVersionsOf(ev.taskId));
      // Note entries and documents are written with task.changed (add_note, attach / delete document).
      if (ev.taskId) {
        inv(keys.noteEntries(ev.taskId));
        inv(keys.taskHandoffs(ev.taskId));
        inv(keys.documents(ev.taskId));
      }
      // Not the question lists: they carry no task fields, and closing / trashing / restoring a task with open
      // questions emits question.changed for each of them (cancelOpenForTask / emitOpenForTask on the server).
      inv(keys.overview());
      inv(keys.waiting());
      // Completions, summaries and links feed an open Export preview.
      inv(keys.changelog(ev.projectId));
      // Delete / restore (and purge) move tasks in and out of the trash.
      inv(keys.trash(ev.projectId));
      inv(keys.projectCounts(ev.projectId));
      break;
    }
    case 'question.changed':
      inv(keys.projects());
      // Rows show openQuestions, the index counts needsInput; relations and time travel do not change. (The server
      // pairs it with task.changed, so in a batch these keys are deduped; mutations invalidate it alone.)
      for (const prefix of taskRowPrefixes(ev.projectId)) inv(prefix);
      if (ev.taskId) inv(keys.task(ev.taskId));
      inv(keys.questions(ev.projectId));
      inv(keys.questionsAcross());
      inv(keys.waiting());
      inv(keys.overview());
      break;
    case 'subtask.changed':
      // Full rows carry subtask counts; time travel counts subtasks in its restore preview. Not the index (no subtask
      // data; a promotion of the parent comes with its own task.changed) nor the relations (task-level only).
      for (const prefix of fullRowPrefixes(ev.projectId)) inv(prefix);
      inv(keys.timeTravelOf(ev.projectId));
      if (ev.taskId) inv(keys.task(ev.taskId));
      if (ev.taskId) inv(keys.noteVersionsOf(ev.taskId));
      inv(keys.overview());
      inv(keys.changelog(ev.projectId));
      inv(keys.trash(ev.projectId));
      inv(keys.projectCounts(ev.projectId));
      // An effort write (subtask.updated {changed: ['effort']}) emits this event: the agent tree's branch costs.
      inv(keys.agentsEffort());
      break;
    case 'activity.added':
      if (ev.taskId) {
        inv(keys.task(ev.taskId));
        inv(keys.taskActivityOf(ev.taskId));
      }
      inv(keys.activity(ev.projectId));
      // Every state change writes activity, so metrics (time in status, sessions, completions) follow it.
      inv(keys.metrics(ev.projectId));
      inv(keys.timeline(ev.projectId));
      break;
    case 'message.changed':
      inv(keys.messages(ev.projectId));
      break;
    case 'template.changed':
      inv(keys.templates(ev.projectId));
      // Schedules show their template by name (renamed / deleted = cleared).
      inv(keys.schedules(ev.projectId));
      break;
    case 'milestone.changed':
      inv(keys.milestones(ev.projectId));
      // A due date change moves the forecast's ideal line and risk.
      inv(keys.milestoneForecastsOf(ev.projectId));
      // A due date change moves the "milestones at risk" tile.
      inv(keys.overview());
      inv(keys.schedules(ev.projectId));
      break;
    case 'sprint.changed':
      inv(keys.sprints(ev.projectId));
      // Starting / completing a sprint changes which tasks a sprint filter (`sprint=active`) matches. Rows hold only
      // `sprintId`, and moved / detached tasks come with their own task.changed, so the index, relations, time travel
      // and milestone rows stay.
      inv(keys.tasks(ev.projectId));
      inv(keys.taskPagesOf(ev.projectId));
      inv(keys.sprintPlansOf(ev.projectId));
      break;
    case 'schedule.changed':
      // Config writes and runs (lastRunAt / nextRunAt); the created task comes with its own task.changed.
      inv(keys.schedules(ev.projectId));
      break;
    case 'review.changed':
      // Settings writes and runs (lastRunAt / lastResult); the report itself is live over the whole board.
      inv(keys.review(ev.projectId));
      break;
    case 'decision.changed':
      // Propose / create, edit, accept, reject, supersede (the timeline entry comes via activity.added).
      inv(keys.decisions(ev.projectId));
      break;
    case 'view.changed':
      inv(keys.views(ev.projectId));
      break;
    case 'label.changed':
      inv(keys.labels(ev.projectId));
      // Schedules show their labels by name (a rename / delete changes them).
      inv(keys.schedules(ev.projectId));
      // Open task details show label names / colours (a rename, recolour or delete makes them stale). Only the
      // details: their watchers, activity, comments and worker runs live under other roots. Rows refresh through the
      // task.changed the server sends when a used label changes.
      inv(keys.taskDetails());
      break;
    case 'app_type.changed':
      inv(keys.appTypes(ev.projectId));
      // Milestones show their app type; open task details their effective type (rows refresh via task.changed).
      inv(keys.milestones(ev.projectId));
      inv(keys.taskDetails());
      break;
    case 'field.changed':
      inv(keys.fields(ev.projectId));
      break;
    case 'webhook.changed':
      // Config, enqueue, attempt results and auto-disable (the timeline entry comes via activity.added).
      inv(keys.webhooks(ev.projectId));
      // Deleting a webhook cascades away its digest schedule (no event of its own).
      inv(keys.digestSettings(ev.projectId));
      // A personal webhook added / removed / toggled changes which notification-grid channels are available.
      inv(keys.notificationSettings());
      if (ev.webhookId) inv(keys.webhookDeliveries(ev.webhookId));
      break;
    case 'watchers.changed':
      if (ev.taskId) inv(keys.taskWatchers(ev.taskId));
      break;
    case 'comment.changed':
      // Add / edit / delete of a comment; the task detail embeds the newest ones and the count.
      if (ev.taskId) {
        inv(keys.comments(ev.taskId));
        inv(keys.task(ev.taskId));
      }
      break;
    case 'notification.changed':
      // Feed, unread count (a child key of notifications()) and settings of the user (the server sends it only to that user's sockets).
      inv(keys.notifications());
      break;
    case 'agent.changed':
      // Only the small agent lists. A heartbeat (throttled, one per agent) must not refetch the board, overview,
      // workers, metrics or timeline: each fresh list is copied into the agents embedded in task rows, task details,
      // overview and workers (api/patchAgents.ts); stale / resume / pause / stop also send task.changed for the
      // agent's open tasks (`orphaned`). Timeline lanes get the fresh lastSeenAt / staleAt patched in too, so an open bar
      // keeps growing with the page's clock tick while its agent is live (lib/activity/timeline settleOpenSessions).
      inv(keys.agents());
      inv(keys.agentsWithRemoved());
      inv(keys.agentsFor(ev.projectId));
      break;
    case 'lease.changed':
      inv(keys.leases(ev.projectId));
      break;
    case 'reservation.changed':
      inv(keys.counters(ev.projectId));
      break;
    case 'device.changed':
      // Board-wide (projectId `_board`): request, approve, reject, revoke, rename, delete, new or revoked host session.
      inv(keys.devices());
      break;
    case 'settings.changed':
      break;
    case 'tips.changed':
      // Project tab and global page (the all-projects report has projectId `_board`): refetch both families.
      inv(keys.tipsAll());
      break;
    case 'agent.tool_calls':
      // Tool-call trace (CONTRACT "Tool-call trace"): only the one agent's call list.
      if (ev.agentId) inv(keys.agentToolCalls(ev.agentId));
      break;
    case 'worker.changed':
      // Workers lists (Agents page, board cards) only.
      inv(keys.allWorkers());
      if (ev.taskId) inv(keys.taskWorkerRuns(ev.taskId));
      break;
  }
  return out;
}

/** Invalidates the keys of one event at once (mutation `onSuccess` handlers; the live feed uses the batcher). */
export function invalidateForEvent(qc: QueryClient, ev: ServerEvent): void {
  invalidateKeys(qc, keysForEvent(ev));
}

export interface InvalidationBatcherOptions {
  /** Quiet period after the last event before the batch is flushed (trailing debounce). Default 150 ms. */
  delayMs?: number;
  /** Longest an event may wait: a continuous stream still flushes at least this often. Default 1000 ms. */
  maxWaitMs?: number;
}

export interface InvalidationBatcher {
  /** Queues the keys of a server event; the batch flushes after the quiet period or the max wait. */
  push(ev: ServerEvent): void;
  /** Invalidates every queued key now (each once) and cancels the timers. */
  flush(): void;
  /** Drops the queued keys without invalidating (the caller is about to invalidate everything). */
  clear(): void;
  /** Flushes what is queued and ignores further events. */
  dispose(): void;
}

const isPrefix = (prefix: QueryKey, key: QueryKey) =>
  prefix.length <= key.length && prefix.every((part, i) => JSON.stringify(part) === JSON.stringify(key[i]));

/**
 * Coalesces event-driven invalidations. A bulk import sends hundreds of events in bursts; invalidating per event
 * restarts the heavy aggregation queries (metrics, timeline, activity, overview, changelog) hundreds of times.
 * The batcher dedupes keys (an identical key, or a key whose prefix is queued too, is invalidated once) and
 * flushes after `delayMs` of quiet, but no later than `maxWaitMs` after the first queued event.
 */
export function createInvalidationBatcher(
  qc: QueryClient,
  options: InvalidationBatcherOptions = {},
): InvalidationBatcher {
  const delayMs = options.delayMs ?? 150;
  const maxWaitMs = options.maxWaitMs ?? 1_000;
  // JSON.stringify(key) -> key, in arrival order.
  const pending = new Map<string, QueryKey>();
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let maxWait: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const cancelTimers = () => {
    if (debounce) clearTimeout(debounce);
    if (maxWait) clearTimeout(maxWait);
    debounce = null;
    maxWait = null;
  };

  const flush = () => {
    cancelTimers();
    if (pending.size === 0) return;
    const queued = [...pending.values()];
    pending.clear();
    // A prefix key (e.g. ['task']) already refetches its children (['task', taskId]); likewise taskPagesOf(projectId)
    // covers that project's taskPagesWithStatus targets.
    invalidateKeys(
      qc,
      queued.filter(
        (key) => !queued.some((other) => other !== key && other.length < key.length && isPrefix(other, key)),
      ),
    );
  };

  return {
    push(ev) {
      if (disposed) return;
      for (const key of keysForEvent(ev)) pending.set(JSON.stringify(key), key);
      if (pending.size === 0) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(flush, delayMs);
      maxWait ??= setTimeout(flush, maxWaitMs);
    },
    flush,
    clear() {
      cancelTimers();
      pending.clear();
    },
    dispose() {
      flush();
      disposed = true;
    },
  };
}
