/**
 * Activity-log helpers: the one-line description of an entry (`describeActivity`), who did it (`actorLabel`),
 * the protocol-mismatch chip of `agent.registered` (`protocolChip`) and the colour of its dot (`activityTone`).
 */
import type { Activity, Effort, Status } from '@awm/shared';
import { absoluteTime, countLabel, formatBytes, truncate } from '@/lib/format';
import { externalRefLabel } from '@/lib/links/github';
import { localToday, shortDate } from '@/lib/tasks/dueDate';
import { effortChipText, hasTokens } from '@/lib/tasks/effort';
import { statusLabel } from '@/lib/tasks/status';

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function statusText(v: unknown): string {
  const s = str(v);
  return s ? statusLabel(s as Status) : '?';
}

/** A measured-effort write: `subtask.updated {changed: ['effort'], effort: Effort | null}` (CONTRACT "Subtask effort"). */
function isEffortWrite(p: Record<string, unknown>): boolean {
  const effort = p.effort;
  const valid =
    effort === null || (typeof effort === 'object' && typeof (effort as { seconds?: unknown }).seconds === 'number');
  return Array.isArray(p.changed) && p.changed.length === 1 && p.changed[0] === 'effort' && valid;
}

/** `ADR-3 "Use SQLite"` from a `decision.*` payload. */
const adr = (p: Record<string, unknown>) => `ADR-${Number(p.number) || '?'} "${truncate(str(p.title))}"`;

/** A reorder (`changed: ['position']` with 1-based `from` / `to`) from the move routes. */
function isMove(p: Record<string, unknown>): p is { changed: string[]; from: number; to: number } {
  return (
    Array.isArray(p.changed) &&
    p.changed.length === 1 &&
    p.changed[0] === 'position' &&
    typeof p.from === 'number' &&
    typeof p.to === 'number'
  );
}

/** ` (3/5 tasks done, 2 open tasks moved to the backlog)` from a `sprint.completed` payload; '' without stats. */
function sprintCompletion(p: Record<string, unknown>): string {
  const s = p.stats as { done?: unknown; total?: unknown; carriedOver?: unknown; openTasks?: unknown } | undefined;
  if (!s || typeof s.done !== 'number' || typeof s.total !== 'number') return '';
  const open = typeof s.carriedOver === 'number' ? s.carriedOver : 0;
  let carry = '';
  if (open > 0) {
    const tasks = countLabel(open, 'open task');
    if (s.openTasks === 'keep') carry = `, ${tasks} kept`;
    else if (s.openTasks === 'move')
      carry = `, ${tasks} moved to ${str(p.toSprint) ? `"${str(p.toSprint)}"` : 'another sprint'}`;
    else carry = `, ${tasks} moved to the backlog`;
  }
  return ` (${s.done}/${s.total} tasks done${carry})`;
}

/** `a, b, c` (first 3, then `+N more`) from a `patterns` payload array. */
function patternList(v: unknown): string {
  const list = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  if (list.length === 0) return '';
  return list.length > 3 ? `${list.slice(0, 3).join(', ')} +${list.length - 3} more` : list.join(', ');
}

function describe(a: Activity): string {
  const p = a.payload;
  switch (a.type) {
    case 'project.created':
      return `created project "${str(p.name)}"`;
    case 'project.updated': {
      const changed = Array.isArray(p.changed) ? p.changed : [];
      if (changed.length === 1 && changed[0] === 'definitionOfDone') return 'updated the Definition of Done';
      return `updated the project${changed.length > 0 ? ` (${changed.join(', ')})` : ''}`;
    }
    case 'agent.registered':
      return `registered as ${str(p.name) || 'an agent'}`;
    case 'task.created': {
      const n = typeof p.subtaskCount === 'number' ? p.subtaskCount : 0;
      const from = str(p.template) ? ` from template "${str(p.template)}"` : '';
      if (str(p.externalRef)) return `imported task "${str(p.title)}" from ${externalRefLabel(str(p.externalRef))}`;
      const schedule = str(p.schedule)
        ? ` (schedule "${str(p.schedule)}"${p.scheduleRun === 'manual' ? ', run now' : ''})`
        : '';
      return `created task "${str(p.title)}"${n > 0 ? ` with ${countLabel(n, 'subtask')}` : ''}${from}${schedule}`;
    }
    case 'task.linked':
      return `created GitHub issue ${externalRefLabel(str(p.externalRef)) ?? ''}`.trimEnd();
    case 'task.paths_reserved':
      return `reserved paths ${patternList(p.patterns)}`;
    case 'task.paths_released': {
      const why = {
        task_done: 'task done',
        task_released: 'task released',
        task_unassigned: 'task unassigned',
        task_deleted: 'task deleted',
      }[str(p.reason)];
      return `released paths ${patternList(p.patterns)}${why ? ` (${why})` : ''}`;
    }
    case 'task.path_conflict':
      return `path conflict: ${str(p.pattern)} overlaps ${str(p.otherTaskKey) || 'another task'} (${str(p.otherPattern)})`;
    case 'task.parked':
      return `parked, waiting for ${str(p.kind)}: ${str(p.target)}`;
    case 'task.unparked':
      return 'stopped waiting';
    case 'task.unlinked':
      return `unlinked ${externalRefLabel(str(p.externalRef)) ?? 'the external issue'}`;
    case 'task.updated': {
      if (isMove(p)) return `moved task from position ${p.from} to ${p.to}`;
      const diffs = [describeLabelDiff(p.labels), describeFieldDiff(p.fields)].filter(Boolean).join('; ');
      if (!diffs) return `updated task (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
      const others = Array.isArray(p.changed) ? p.changed.filter((c) => c !== 'labels' && c !== 'fields') : [];
      return others.length > 0 ? `updated task (${others.join(', ')}); ${diffs}` : diffs;
    }
    case 'task.status_changed': {
      const dod = p.dod as { confirmed?: unknown; total?: unknown } | undefined;
      const dodText =
        dod && typeof dod.confirmed === 'number' && typeof dod.total === 'number'
          ? ` · DoD ${dod.confirmed}/${dod.total}`
          : '';
      const pos = p.position as { from?: unknown; to?: unknown } | undefined;
      const posText = pos && typeof pos.to === 'number' ? ` (position ${pos.to})` : '';
      return `moved task from ${statusText(p.from)} to ${statusText(p.to)}${posText}${dodText}`;
    }
    case 'task.deleted':
      return `moved task "${str(p.title)}" to the trash`;
    case 'task.restored':
      return `restored task "${str(p.title)}"`;
    case 'subtask.created':
      return `added subtask "${str(p.title)}"`;
    case 'subtask.updated':
      if (isMove(p)) return `moved subtask from position ${p.from} to ${p.to}`;
      if (isEffortWrite(p))
        return p.effort
          ? `recorded effort ${effortChipText(p.effort as Effort)}${hasTokens(p.effort as Effort) ? ' tok' : ''}`
          : 'cleared the effort';
      return `updated subtask (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'subtask.status_changed':
      return `moved subtask from ${statusText(p.from)} to ${statusText(p.to)}`;
    case 'subtask.deleted':
      return `moved subtask "${str(p.title)}" to the trash`;
    case 'subtask.restored':
      return `restored subtask "${str(p.title)}"`;
    case 'trash.purged': {
      const n = (v: unknown) => (typeof v === 'number' ? v : 0);
      return `purged ${countLabel(n(p.tasks), 'task')} and ${countLabel(n(p.subtasks), 'subtask')} from the trash`;
    }
    case 'criterion.added':
      return `added criterion "${truncate(str(p.text))}"`;
    case 'criterion.updated': {
      const changed = Array.isArray(p.changed) ? p.changed : [];
      const text = `"${truncate(str(p.text))}"`;
      if (changed.includes('done') && !changed.includes('text'))
        return `${p.done === true ? 'ticked' : 'unticked'} criterion ${text}`;
      return `edited criterion ${text}`;
    }
    case 'criterion.removed':
      return `removed criterion "${truncate(str(p.text))}"`;
    case 'note.added':
      return `added a ${p.subtaskId ? 'subtask ' : ''}note: ${truncate(str(p.text))}`;
    case 'task.claimed':
      return `claimed the task${p.stale === true ? ' from a stale agent' : ''}`;
    case 'task.released':
      // `reason` = the automatic release of a todo held by a gone agent (the row's actor is that agent).
      if (p.reason === 'removed' || p.reason === 'stale')
        return `was unassigned automatically (agent ${p.reason} for over ${countLabel(Number(p.unassignDays), 'day')})`;
      return 'released the task';
    case 'task.dependencies_changed': {
      const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
      if (p.reason === 'deleted') return 'lost a dependency (the prerequisite task was deleted)';
      const parts = [
        n(p.added) > 0 ? `added ${countLabel(n(p.added), 'dependency', 'dependencies')}` : '',
        n(p.removed) > 0 ? `removed ${countLabel(n(p.removed), 'dependency', 'dependencies')}` : '',
      ].filter(Boolean);
      return parts.length > 0 ? parts.join(', ') : 'changed dependencies';
    }
    case 'agent.stale': {
      const n = typeof p.orphanedTaskCount === 'number' ? p.orphanedTaskCount : 0;
      return `stopped responding${n > 0 ? ` (${countLabel(n, 'open task')} orphaned)` : ''}`;
    }
    case 'agent.resumed':
      return 'is back';
    case 'agent.removed':
      if (p.reason === 'task_done') return 'removed from the agent list (task done)';
      return `removed from the agent list (idle${typeof p.idleMinutes === 'number' ? ` ${p.idleMinutes} min` : ''})`;
    case 'agent.restored':
      return 'is back on the agent list';
    case 'agent.role_changed': {
      const name = str(p.name) || 'an agent';
      return str(p.to) ? `set the role of ${name} to ${str(p.to)}` : `cleared the role of ${name}`;
    }
    case 'agent.description_changed':
      return str(p.to) ? `is now: ${truncate(str(p.to))}` : 'cleared its description';
    case 'agent.paused':
      return `paused ${str(p.name) || 'an agent'}${str(p.reason) ? `: ${truncate(str(p.reason))}` : ''}`;
    case 'agent.unpaused':
      return `resumed ${str(p.name) || 'an agent'}`;
    case 'agent.stop_requested':
      return `asked ${str(p.name) || 'an agent'} to stop${str(p.reason) ? `: ${truncate(str(p.reason))}` : ''}`;
    case 'agent.stop_cancelled':
      return `cancelled the stop request of ${str(p.name) || 'an agent'}`;
    case 'agent.stop_acknowledged': {
      const n = Array.isArray(p.releasedTaskIds) ? p.releasedTaskIds.length : 0;
      return `stopped${n > 0 ? ` (released ${countLabel(n, 'task')})` : ''}`;
    }
    // Workers (CONTRACT "Workers").
    case 'worker.started':
      return `started worker${str(p.host) ? ` on ${str(p.host)}` : ''}${typeof p.slot === 'number' ? ` (slot ${p.slot})` : ''}`;
    case 'worker.stopped':
      return `worker stopped${str(p.reason) ? `: ${truncate(str(p.reason))}` : ''}`;
    case 'worker.phase':
      return `worker${typeof p.attempt === 'number' ? ` attempt ${p.attempt}` : ''}: ${str(p.from) ? `${str(p.from)} → ` : ''}${str(p.phase) || '?'}`;
    case 'worker.run_finished': {
      const detail = str(p.prUrl) ? ` (${str(p.prUrl)})` : str(p.error) ? `: ${truncate(str(p.error))}` : '';
      return `worker run${typeof p.attempt === 'number' ? ` ${p.attempt}` : ''} finished: ${str(p.outcome) || '?'}${p.escalated === true ? ', escalated' : ''}${detail}`;
    }
    case 'task.orphaned':
      return `task orphaned: ${str(p.agentName) || 'its agent'} stopped responding`;
    case 'task.due_soon': {
      const days = Number(p.daysLeft);
      const when =
        days === 0 ? 'today' : days === 1 ? 'tomorrow' : str(p.dueDate) ? shortDate(str(p.dueDate), localToday()) : '';
      return `due soon${when ? `: due ${when}` : ''}`;
    }
    case 'task.overdue': {
      const n = Number(p.daysOverdue);
      const date = str(p.dueDate) ? ` (${shortDate(str(p.dueDate), localToday())})` : '';
      return n > 0 ? `overdue: ${countLabel(n, 'day')} past due${date}` : `overdue${date}`;
    }
    case 'question.asked':
      if (p.provisional === true)
        return `decided provisionally "${truncate(str(p.recommended))}": "${truncate(str(p.question))}"`;
      return `asked: "${truncate(str(p.question))}"`;
    case 'question.answered':
      if (p.provisional === 'confirmed' || p.provisional === 'overturned')
        return `${p.provisional}: "${truncate(str(p.answer))}"`;
      return `answered: "${truncate(str(p.answer))}"`;
    case 'question.cancelled':
      if (p.reason === 'task_done') return 'question closed (task done)';
      return str(p.cancelReason) ? `cancelled a question: ${truncate(str(p.cancelReason))}` : 'cancelled a question';
    case 'task.handoff':
      return `wrote handoff: ${truncate(str(p.changed))}`;
    case 'task.returned':
      return `sent the task back from review: ${truncate(str(p.comment))}`;
    case 'task.review_recorded': {
      if (p.verdict === 'pass') return `review passed on ${str(p.sha)} (${str(p.focus)}, ${str(p.model)})`;
      return `review failed on ${str(p.sha)}: ${typeof p.confirmed === 'number' ? p.confirmed : 0} confirmed`;
    }
    case 'task.budget_warned': {
      const usd = (v: unknown) => (typeof v === 'number' ? `$${v.toFixed(2)}` : '?');
      return `budget ${Number(p.threshold) || 0}% reached: ${usd(p.spentUsd)} of ${usd(p.budgetUsd)} used`;
    }
    case 'task.gate_checked': {
      const failed = Array.isArray(p.failed) ? p.failed.map(String) : [];
      return p.ok
        ? `gates passed on ${str(p.sha)}`
        : `gates failed on ${str(p.sha)}${failed.length > 0 ? `: ${failed.join(', ')}` : ''}`;
    }
    case 'task.check_reported': {
      const failures = typeof p.failures === 'number' ? p.failures : 0;
      const retried = typeof p.retriedPass === 'number' ? p.retriedPass : 0;
      const detail = [
        failures > 0 ? countLabel(failures, 'failure') : '',
        retried > 0 ? `${countLabel(retried, 'test')} passed on retry` : '',
      ].filter(Boolean);
      return `${str(p.kind)} ${p.status === 'passed' ? 'passed' : 'failed'}${detail.length > 0 ? ` (${detail.join(', ')})` : ''}`;
    }
    case 'task.relations_changed': {
      const list = (v: unknown): { title: string; relation: string }[] =>
        Array.isArray(v)
          ? v.map((c) => ({
              title: str((c as { title?: unknown })?.title),
              relation: str((c as { relation?: unknown })?.relation),
            }))
          : [];
      const added = list(p.added);
      const removed = list(p.removed);
      if (added.length + removed.length === 0) return 'changed relations';
      if (added.length + removed.length === 1) {
        if (removed.length === 1) return `removed relation to "${removed[0]!.title}"`;
        const a = added[0]!;
        if (a.relation === 'duplicates') return `marked as duplicate of "${a.title}"`;
        if (a.relation === 'duplicatedBy') return `"${a.title}" marked as a duplicate of this task`;
        return `related to "${a.title}"`;
      }
      const parts = [
        added.length > 0 ? `added ${countLabel(added.length, 'relation')}` : '',
        removed.length > 0 ? `removed ${removed.length}` : '',
      ].filter(Boolean);
      return parts.join(', ');
    }
    case 'pr.merged': {
      const pr =
        str(p.repo) && typeof p.number === 'number' ? `${str(p.repo)}#${p.number}` : str(p.url) || 'a linked PR';
      return `pull request ${pr} merged${str(p.movedTo) ? `; moved the task to ${statusText(p.movedTo)}` : ''}`;
    }
    case 'message.posted':
      return `→ ${str(p.toName) || (p.toAgentId ? 'an agent' : 'everyone')}: "${truncate(str(p.text))}"`;
    case 'links.changed':
      return describeLinks(p);
    case 'pr.linked': {
      const n = Number(p.number);
      const key = str(p.matchedKey);
      const where = str(p.matchedIn);
      const via = key ? ` by key ${key}${where ? ` (${where})` : ''}` : '';
      return `PR ${n ? `#${n}` : str(p.url)} linked${via}`;
    }
    case 'task.auto_resumed':
      return `auto-resumed the orphaned task (attempt ${Number(p.attempt) || 1}/${Number(p.maxAttempts) || 1})`;
    case 'task.auto_resume_gave_up':
      return `gave up auto-resuming after ${Number(p.attempts) || 0}/${Number(p.maxAttempts) || 0} attempts`;
    case 'task.overlap_warned': {
      const files = Array.isArray(p.files) ? p.files.map(str) : [];
      return `file overlap with ${str(p.otherKey) || str(p.otherTaskId)}: ${files.join(', ')}`;
    }
    case 'document.attached': {
      const v = Number(p.version) || 1;
      return `attached document "${str(p.name)}"${v > 1 ? ` (v${v})` : ''}${p.subtaskId ? ' to a subtask' : ''}`;
    }
    case 'document.deleted':
      return `deleted document "${str(p.name)}"`;
    case 'comment.added':
      return `${p.parentCommentId ? 'replied' : 'commented'}: "${truncate(str(p.excerpt))}"`;
    case 'reaction.toggled':
      return `${p.added === false ? 'removed the reaction' : 'reacted'} ${str(p.emoji)} ${p.added === false ? 'from' : 'to'} a ${p.targetKind === 'message' ? 'message' : 'comment'}`;
    case 'comment.edited':
      return `edited a comment: "${truncate(str(p.excerpt))}"`;
    case 'comment.deleted':
      return p.byAdmin === true ? 'deleted a comment (as admin)' : 'deleted a comment';
    case 'comment.mentioned': {
      const names = Array.isArray(p.mentions)
        ? p.mentions.map((m) => str((m as { name?: unknown })?.name)).filter(Boolean)
        : [];
      return names.length > 0
        ? `mentioned ${names.map((n) => `@${n}`).join(', ')}`
        : `mentioned someone in a comment: "${truncate(str(p.excerpt))}"`;
    }
    case 'project.member_added':
      return `added ${str(p.userName) || 'a user'} as ${str(p.role) || 'member'}`;
    case 'project.member_removed':
      return `removed ${str(p.userName) || 'a user'} (${str(p.role) || 'member'})`;
    case 'project.member_role_changed':
      return `changed ${str(p.userName) || 'a user'} from ${str(p.from)} to ${str(p.to)}`;
    case 'project.visibility_changed':
      return `made the project ${str(p.to)}`;
    case 'user.invited':
      return `invited ${str(p.email) || 'someone'} as ${str(p.role) || 'member'}`;
    case 'invite.accepted':
      return `${str(p.userName) || 'someone'} accepted the invite`;
    case 'backup.completed': {
      const pruned = Number(p.pruned) || 0;
      const extra = [
        pruned > 0 ? `pruned ${pruned}` : '',
        p.copied ? `copied to ${str(p.copied)}` : '',
        p.retentionError ? `retention failed: ${str(p.retentionError)}` : '',
      ]
        .filter(Boolean)
        .join('; ');
      return `backed up the database (${formatBytes(Number(p.bytes) || 0)}${extra ? `; ${extra}` : ''})`;
    }
    case 'backup.failed':
      return `database backup failed at ${str(p.stage) || 'backup'}: ${truncate(str(p.error))}`;
    case 'project.dod_seeded':
      return 'added the default Definition of Done';
    case 'project.notes_updated':
      if (p.mode === 'append') return `added to project notes: ${truncate(str(p.excerpt))}`;
      return Number(p.length) === 0
        ? 'cleared the project notes'
        : `updated project notes (${Number(p.length) || 0} chars)`;
    case 'template.created':
      return `created template "${str(p.name)}"`;
    case 'template.updated':
      return `updated template "${str(p.name)}" (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'template.deleted':
      return `deleted template "${str(p.name)}"`;
    case 'milestone.created':
      return `created milestone "${str(p.name)}"${p.dueDate ? ` (due ${str(p.dueDate)})` : ''}`;
    case 'milestone.updated':
      return `updated milestone "${str(p.name)}" (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'milestone.deleted': {
      const n = Number(p.detachedTasks) || 0;
      return `deleted milestone "${str(p.name)}"${n > 0 ? ` (${countLabel(n, 'task')} left without one)` : ''}`;
    }
    case 'sprint.created':
      return `created sprint "${str(p.name)}"${p.startDate && p.endDate ? ` (${str(p.startDate)} to ${str(p.endDate)})` : ''}`;
    case 'sprint.updated':
      return `updated sprint "${str(p.name)}" (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'sprint.started':
      return `started sprint "${str(p.name)}"`;
    case 'sprint.completed':
      return `completed sprint "${str(p.name)}"${sprintCompletion(p)}`;
    case 'sprint.deleted': {
      const n = Number(p.detachedTasks) || 0;
      return `deleted sprint "${str(p.name)}"${n > 0 ? ` (${countLabel(n, 'task')} moved to the backlog)` : ''}`;
    }
    case 'decision.proposed':
      return `proposed ${adr(p)}${typeof p.supersedes === 'number' ? ` (supersedes ADR-${p.supersedes})` : ''}`;
    case 'decision.accepted':
      return p.created === true ? `recorded ${adr(p)} as accepted` : `accepted ${adr(p)}`;
    case 'decision.rejected':
      return `rejected ${adr(p)}`;
    case 'decision.revoked':
      return `revoked ${adr(p)}`;
    case 'decision.superseded':
      return `${adr(p)} superseded by ADR-${Number(p.byNumber) || '?'}`;
    case 'decision.voted':
      return p.vote === 'for' || p.vote === 'against' ? `voted ${p.vote} ${adr(p)}` : `withdrew the vote on ${adr(p)}`;
    case 'lease.acquired':
      return `acquired lease "${str(p.name)}"`;
    case 'lease.released':
      return `released lease "${str(p.name)}"${p.reason && p.reason !== 'released' ? ` (${str(p.reason)})` : ''}`;
    case 'lease.queued':
      return `queued for lease "${str(p.name)}"${typeof p.position === 'number' ? ` (position ${p.position})` : ''}`;
    case 'reservation.created':
      return `reserved ${str(p.counter)} ${str(p.value)}`;
    case 'reservation.released':
      return `released reservation ${str(p.counter)} ${str(p.value)}${p.reason && p.reason !== 'released' ? ` (${str(p.reason)})` : ''}`;
    case 'decision.updated':
      return `updated ${adr(p)} (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'field.created':
      return `created ${str(p.type) ? `${str(p.type).replace(/_/g, '-')} ` : ''}field "${str(p.name)}"`;
    case 'field.updated':
      return describeFieldUpdate(p);
    case 'field.deleted':
      return `deleted field "${str(p.name)}"${typeof p.valueCount === 'number' && p.valueCount > 0 ? ` and ${countLabel(p.valueCount, 'value')}` : ''}`;
    case 'label.created':
      return `created label "${str(p.name)}"`;
    case 'label.updated':
      return `updated label "${str(p.name)}" (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'label.deleted': {
      const n = Number(p.detachedTasks) || 0;
      return `deleted label "${str(p.name)}"${n > 0 ? ` (removed from ${countLabel(n, 'task')})` : ''}`;
    }
    case 'app_type.created':
      return `created app type "${str(p.name)}"`;
    case 'app_type.updated':
      return `updated app type "${str(p.name)}" (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'app_type.deleted': {
      const n = Number(p.detachedTasks) || 0;
      return `deleted app type "${str(p.name)}"${n > 0 ? ` (removed from ${countLabel(n, 'task')})` : ''}`;
    }
    case 'view.created':
      return `saved view "${str(p.name)}"${p.isDefault === true ? ' (default)' : ''}`;
    case 'view.updated':
      return `updated view "${str(p.name)}" (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'view.deleted':
      return `deleted view "${str(p.name)}"`;
    case 'task.archived':
      return p.auto === true ? 'auto-archived task' : 'archived task';
    case 'task.unarchived':
      return p.reason === 'reopened' ? 'reopened task (unarchived)' : 'unarchived task';
    case 'webhook.created':
      return `added webhook "${str(p.name)}" (${str(p.format) || 'json'} to ${str(p.host)})`;
    case 'webhook.updated':
      return `updated webhook "${str(p.name)}" (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'webhook.deleted':
      return `deleted webhook "${str(p.name)}"`;
    case 'webhook.disabled':
      return `disabled webhook "${str(p.name)}": ${str(p.reason) || 'too many failed deliveries'}`;
    case 'schedule.created':
      return `created schedule "${str(p.name)}" (${str(p.cron)}${str(p.timezone) && p.timezone !== 'UTC' ? ` ${str(p.timezone)}` : ''})`;
    case 'schedule.updated':
      return `updated schedule "${str(p.name)}" (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'schedule.deleted':
      return `deleted schedule "${str(p.name)}"`;
    case 'schedule.disabled':
      return `disabled schedule "${str(p.name)}" after ${typeof p.failures === 'number' ? p.failures : 'too many'} failed runs${str(p.error) ? `: ${str(p.error)}` : ''}`;
    case 'digest.disabled':
      return `turned off the project digest after ${typeof p.failures === 'number' ? p.failures : 'too many'} failed runs${str(p.error) ? `: ${str(p.error)}` : ''}`;
    case 'review.run': {
      const n = typeof p.total === 'number' ? p.total : 0;
      return `ran the board review (${n > 0 ? countLabel(n, 'finding') : 'no findings'})`;
    }
    case 'review.disabled':
      return `turned off the board review schedule after ${typeof p.failures === 'number' ? p.failures : 'too many'} failed runs${str(p.error) ? `: ${str(p.error)}` : ''}`;
    case 'project.imported': {
      const n = typeof p.tasks === 'number' ? p.tasks : 0;
      const src = p.source === 'trello' ? 'Trello' : p.source === 'awm-json' ? 'AWM JSON' : 'CSV';
      return `imported ${countLabel(n, 'task')} from ${src}${str(p.fileName) ? ` (${str(p.fileName)})` : ''}`;
    }
    case 'project.restored': {
      const n = typeof p.changes === 'number' ? p.changes : 0;
      const at = str(p.at) ? absoluteTime(str(p.at)) : '?';
      return `restored the board to ${at} (${countLabel(n, 'change')}; backup ${str(p.backupPath) || '?'})`;
    }
  }
}

/** One-line description of an activity entry; rows a board restore wrote (`via: 'restore'`) say so. */
export function describeActivity(a: Activity): string {
  const text = describe(a);
  return a.payload.via === 'restore' ? `${text} (board restore)` : text;
}

/** `added label "api", removed labels "ui", "docs"` for a `task.updated` labels diff; '' when there is none. */
function describeLabelDiff(diff: unknown): string {
  if (!diff || typeof diff !== 'object') return '';
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const { added, removed } = diff as { added?: unknown; removed?: unknown };
  const part = (verb: string, list: string[]) =>
    list.length > 0 ? `${verb} label${list.length > 1 ? 's' : ''} ${list.map((n) => `"${n}"`).join(', ')}` : '';
  return [part('added', names(added)), part('removed', names(removed))].filter(Boolean).join(', ');
}

/** A field value from an activity payload (display form: option names, null = unset) as text. */
function fieldValueLabel(v: unknown): string {
  if (v === null || v === undefined) return 'nothing';
  if (Array.isArray(v)) return v.length === 0 ? 'nothing' : v.map(String).join(', ');
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return String(v);
}

/** `set Severity to high, cleared Due` for a `task.updated` fields diff `{<name>: {from, to}}`; '' when there is none. */
function describeFieldDiff(diff: unknown): string {
  if (!diff || typeof diff !== 'object' || Array.isArray(diff)) return '';
  return Object.entries(diff as Record<string, unknown>)
    .map(([name, change]) => {
      const to = change && typeof change === 'object' ? (change as { to?: unknown }).to : undefined;
      const unset = to === null || to === undefined || (Array.isArray(to) && to.length === 0);
      return unset ? `cleared ${name}` : `set ${name} to ${fieldValueLabel(to)}`;
    })
    .join(', ');
}

/** `archived field "Severity"`, `updated field "Severity" (name); removed 2 options, detached 3 tasks`. */
function describeFieldUpdate(p: Record<string, unknown>): string {
  const name = `"${str(p.name)}"`;
  const changed = Array.isArray(p.changed) ? p.changed.filter((c): c is string => typeof c === 'string') : [];
  const extras = [
    typeof p.removedOptions === 'number' && p.removedOptions > 0
      ? `removed ${countLabel(p.removedOptions, 'option')}`
      : '',
    Array.isArray(p.removedOptions) && p.removedOptions.length > 0
      ? `removed ${countLabel(p.removedOptions.length, 'option')}`
      : '',
    typeof p.detachedTasks === 'number' && p.detachedTasks > 0 ? `cleared ${countLabel(p.detachedTasks, 'task')}` : '',
  ].filter(Boolean);
  const rest = changed.filter((c) => c !== 'archived');
  if (changed.includes('archived') && rest.length === 0 && extras.length === 0) {
    return p.archived === false ? `unarchived field ${name}` : `archived field ${name}`;
  }
  const head = `updated field ${name}${changed.length > 0 ? ` (${changed.join(', ')})` : ''}`;
  return extras.length > 0 ? `${head}; ${extras.join(', ')}` : head;
}

/** "linked 2 files, 1 commit, 1 PR" / "unlinked 1 file" (+ " on a subtask") for a `links.changed` payload. */
function describeLinks(p: Record<string, unknown>): string {
  const count = (side: unknown, key: 'files' | 'commits' | 'prs') => {
    const list = side && typeof side === 'object' ? (side as Record<string, unknown>)[key] : undefined;
    return Array.isArray(list) ? list.length : 0;
  };
  const amount = (side: unknown) =>
    [
      count(side, 'files') > 0 ? countLabel(count(side, 'files'), 'file') : '',
      count(side, 'commits') > 0 ? countLabel(count(side, 'commits'), 'commit') : '',
      count(side, 'prs') > 0 ? countLabel(count(side, 'prs'), 'PR') : '',
    ]
      .filter(Boolean)
      .join(', ');
  const parts = [
    amount(p.added) ? `linked ${amount(p.added)}` : '',
    amount(p.removed) ? `unlinked ${amount(p.removed)}` : '',
  ].filter(Boolean);
  return `${parts.length > 0 ? parts.join('; ') : 'changed links'}${p.subtaskId ? ' on a subtask' : ''}`;
}

/**
 * Amber chip text for an `agent.registered` entry whose client spoke another protocol
 * (CONTRACT "Protocol versioning"); null when current or for rows recorded before versioning.
 */
export function protocolChip(a: Activity): string | null {
  if (a.type !== 'agent.registered') return null;
  const { protocolStatus, clientProtocol } = a.payload;
  const n = typeof clientProtocol === 'number' ? clientProtocol : 0;
  if (protocolStatus === 'outdated') return `outdated instructions (protocol ${n})`;
  if (protocolStatus === 'newer') return `newer client (protocol ${n})`;
  return null;
}

/**
 * Who did it: the agent name, "AWM" for the server's own sweeps / auto-disable, scheduled recurring tasks and
 * `awm purge`, the named user of a human row (CONTRACT "Users"), else "You" (an anonymous human in the UI).
 */
export function actorLabel(a: Activity): string {
  if (a.agentName) return a.agentName;
  if (a.userName) return a.userName;
  if (a.type === 'task.archived' && a.payload.auto === true) return 'AWM';
  if (a.type === 'task.created' && a.payload.scheduleRun === 'auto') return 'AWM';
  if (a.type === 'review.run' && a.payload.scheduleRun === 'auto') return 'AWM';
  return a.type === 'webhook.disabled' ||
    a.type === 'schedule.disabled' ||
    a.type === 'digest.disabled' ||
    a.type === 'review.disabled' ||
    a.type === 'trash.purged' ||
    a.type === 'backup.completed' ||
    a.type === 'backup.failed' ||
    a.type === 'task.due_soon' ||
    a.type === 'task.overdue'
    ? 'AWM'
    : 'You';
}

/**
 * Colour of the dot in front of an activity entry (spec 1.5): purple = a question to the human, green = something
 * finished, amber = something blocked, accent (blue) = claim / in progress / subtask work, neutral = everything else.
 * The names are a subset of `DotTone` (lib/tones.ts), so the result can be passed to `<Dot tone={...} />` directly.
 */
export type ActivityTone = 'purple' | 'green' | 'amber' | 'accent' | 'neutral';

function statusTone(to: unknown): ActivityTone {
  switch (to) {
    case 'done':
      return 'green';
    case 'blocked':
      return 'amber';
    case 'in_progress':
      return 'accent';
    case 'in_review':
      return 'purple';
    default:
      return 'neutral';
  }
}

export function activityTone(a: Pick<Activity, 'type' | 'payload'>): ActivityTone {
  switch (a.type) {
    case 'question.asked':
    case 'question.answered':
      return 'purple';
    case 'task.status_changed':
    case 'subtask.status_changed':
      return statusTone(a.payload.to);
    case 'task.claimed':
    case 'subtask.created':
    case 'subtask.updated':
    case 'subtask.restored':
      return 'accent';
    case 'task.handoff':
      return 'green';
    case 'task.returned':
      return 'purple';
    case 'task.orphaned':
    case 'task.due_soon':
    case 'task.overdue':
    case 'agent.stale':
    case 'agent.paused':
    case 'agent.stop_requested':
      return 'amber';
    default:
      return 'neutral';
  }
}
