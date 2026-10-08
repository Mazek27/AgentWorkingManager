import { Link } from 'react-router';
import type { Activity } from '@awm/shared';
import { useTick } from '../hooks/useTick';
import { statusLabel, timeAgo } from '../lib/format';
import { externalRefLabel } from '../lib/github';
import type { Status } from '@awm/shared';
import { EmptyState } from './EmptyState';

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function statusText(v: unknown): string {
  const s = str(v);
  return s ? statusLabel(s as Status) : '?';
}

function truncate(s: string, n = 120): string {
  return s.length > n ? `${s.slice(0, n)}...` : s;
}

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

export function describeActivity(a: Activity): string {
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
      return `created task "${str(p.title)}"${n > 0 ? ` with ${n} subtask${n === 1 ? '' : 's'}` : ''}${from}`;
    }
    case 'task.linked':
      return `created GitHub issue ${externalRefLabel(str(p.externalRef)) ?? ''}`.trimEnd();
    case 'task.unlinked':
      return `unlinked ${externalRefLabel(str(p.externalRef)) ?? 'the external issue'}`;
    case 'task.updated':
      if (isMove(p)) return `moved task from position ${p.from} to ${p.to}`;
      return `updated task (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'task.status_changed': {
      const dod = p.dod as { confirmed?: unknown; total?: unknown } | undefined;
      const dodText =
        dod && typeof dod.confirmed === 'number' && typeof dod.total === 'number' ? ` · DoD ${dod.confirmed}/${dod.total}` : '';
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
      return `updated subtask (${Array.isArray(p.changed) ? p.changed.join(', ') : 'fields'})`;
    case 'subtask.status_changed':
      return `moved subtask from ${statusText(p.from)} to ${statusText(p.to)}`;
    case 'subtask.deleted':
      return `moved subtask "${str(p.title)}" to the trash`;
    case 'subtask.restored':
      return `restored subtask "${str(p.title)}"`;
    case 'trash.purged': {
      const n = (v: unknown) => (typeof v === 'number' ? v : 0);
      const plural = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
      return `purged ${plural(n(p.tasks), 'task')} and ${plural(n(p.subtasks), 'subtask')} from the trash`;
    }
    case 'note.added':
      return `added a ${p.subtaskId ? 'subtask ' : ''}note: ${truncate(str(p.text))}`;
    case 'task.claimed':
      return `claimed the task${p.stale === true ? ' from a stale agent' : ''}`;
    case 'task.released':
      return 'released the task';
    case 'task.dependencies_changed': {
      const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
      if (p.reason === 'deleted') return 'lost a dependency (the prerequisite task was deleted)';
      const parts = [
        n(p.added) > 0 ? `added ${n(p.added)} dependenc${n(p.added) === 1 ? 'y' : 'ies'}` : '',
        n(p.removed) > 0 ? `removed ${n(p.removed)} dependenc${n(p.removed) === 1 ? 'y' : 'ies'}` : '',
      ].filter(Boolean);
      return parts.length > 0 ? parts.join(', ') : 'changed dependencies';
    }
    case 'agent.stale': {
      const n = typeof p.orphanedTaskCount === 'number' ? p.orphanedTaskCount : 0;
      return `stopped responding${n > 0 ? ` (${n} open task${n === 1 ? '' : 's'} orphaned)` : ''}`;
    }
    case 'agent.resumed':
      return 'is back';
    case 'task.orphaned':
      return `task orphaned: ${str(p.agentName) || 'its agent'} stopped responding`;
    case 'question.asked':
      return `asked: "${truncate(str(p.question))}"`;
    case 'question.answered':
      return `answered: "${truncate(str(p.answer))}"`;
    case 'question.cancelled':
      return p.reason === 'task_done' ? 'question closed (task done)' : 'cancelled a question';
    case 'task.handoff':
      return `wrote handoff: ${truncate(str(p.changed))}`;
    case 'message.posted':
      return `→ ${str(p.toName) || (p.toAgentId ? 'an agent' : 'everyone')}: "${truncate(str(p.text))}"`;
    case 'links.changed':
      return describeLinks(p);
    case 'project.notes_updated':
      if (p.mode === 'append') return `added to project notes: ${truncate(str(p.excerpt))}`;
      return Number(p.length) === 0 ? 'cleared the project notes' : `updated project notes (${Number(p.length) || 0} chars)`;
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
      return `deleted milestone "${str(p.name)}"${n > 0 ? ` (${n} task${n === 1 ? '' : 's'} left without one)` : ''}`;
    }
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
  }
}

/** "linked 2 files, 1 commit" / "unlinked 1 file" (+ " on a subtask") for a `links.changed` payload. */
function describeLinks(p: Record<string, unknown>): string {
  const count = (side: unknown, key: 'files' | 'commits') => {
    const list = side && typeof side === 'object' ? (side as Record<string, unknown>)[key] : undefined;
    return Array.isArray(list) ? list.length : 0;
  };
  const amount = (side: unknown) =>
    [
      count(side, 'files') > 0 ? `${count(side, 'files')} file${count(side, 'files') === 1 ? '' : 's'}` : '',
      count(side, 'commits') > 0 ? `${count(side, 'commits')} commit${count(side, 'commits') === 1 ? '' : 's'}` : '',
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
 * Who did it: the agent name, "AWM" for the server's own sweeps / auto-disable and `awm purge`, else the human in
 * the UI.
 */
export function actorLabel(a: Activity): string {
  if (a.agentName) return a.agentName;
  if (a.type === 'task.archived' && a.payload.auto === true) return 'AWM';
  return a.type === 'webhook.disabled' || a.type === 'trash.purged' ? 'AWM' : 'you (UI)';
}

export function ActivityTimeline({
  activity,
  linkTasks = false,
}: {
  activity: Activity[];
  /** Link entries to their task page (for project-level feeds). */
  linkTasks?: boolean;
}) {
  const now = useTick(30_000);
  if (activity.length === 0) {
    return <EmptyState title="No activity yet" />;
  }
  return (
    <ol className="space-y-3">
      {activity.map((a) => {
        const description = describeActivity(a);
        const chip = protocolChip(a);
        const text = chip ? (
          <>
            {description}{' '}
            <span className="whitespace-nowrap rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
              {chip}
            </span>
          </>
        ) : (
          description
        );
        // Trashed tasks still open (read-only, with Restore); purged ones have no taskId any more.
        const linkable = linkTasks && a.taskId;
        return (
          <li key={a.id} className="text-sm">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-medium">{actorLabel(a)}</span>
              <span className="shrink-0 text-xs text-slate-500 dark:text-zinc-400">
                {timeAgo(a.createdAt, now)}
              </span>
            </div>
            {linkable ? (
              <Link
                to={`/projects/${a.projectId}/tasks/${a.taskId}`}
                className="block break-words text-slate-600 hover:underline dark:text-zinc-300"
              >
                {text}
              </Link>
            ) : (
              <p className="break-words text-slate-600 dark:text-zinc-300">{text}</p>
            )}
          </li>
        );
      })}
    </ol>
  );
}
