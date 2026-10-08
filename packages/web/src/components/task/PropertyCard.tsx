import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { STATUSES } from '@awm/shared';
import type { Milestone, Status, TaskDetail, TaskRef } from '@awm/shared';
import { agentState, agentStateTitle, statusLabel, timeAgo } from '../../lib/format';
import { btnLink, card, input } from '../../lib/ui';
import { LiveDot } from '../LiveDot';
import { Dot } from '../ui/Dot';
import type { DotTone } from '../ui/Dot';

const STATUS_TEXT: Record<Status, string> = {
  todo: 'text-fg',
  in_progress: 'text-accent-text',
  blocked: 'text-amber-text',
  done: 'text-green-text',
};

const STATUS_DOT: Record<Status, DotTone> = {
  todo: 'todo',
  in_progress: 'accent',
  blocked: 'amber',
  done: 'green',
};

function Row({ label, children, align = 'center' }: { label: ReactNode; children: ReactNode; align?: 'center' | 'start' }) {
  return (
    <div
      className={`flex justify-between gap-3 border-b border-divider py-2.5 text-sm last:border-b-0 ${
        align === 'start' ? 'items-start' : 'items-center'
      }`}
    >
      {label}
      {children}
    </div>
  );
}

function TaskLink({ projectId, task }: { projectId: string; task: TaskRef }) {
  return (
    <Link to={`/projects/${projectId}/tasks/${task.id}`} className="min-w-0 break-words text-right hover:text-accent hover:underline">
      {task.title}
      <span className="sr-only"> ({statusLabel(task.status)})</span>
    </Link>
  );
}

export interface PropertyCardProps {
  task: TaskDetail;
  now: number;
  /** A property mutation is in flight: controls are disabled. */
  pending?: boolean;
  /** The project's milestones (the row is hidden when there are none and the task has none). */
  milestones: readonly Milestone[];
  /** Tasks that can be added as a prerequisite (not this task, not already a prerequisite). */
  dependencyCandidates: readonly TaskRef[];
  onStatusChange: (status: Status) => void;
  onUnassign: () => void;
  onAddDependency: (id: string) => void;
  onRemoveDependency: (id: string) => void;
  onMilestoneChange: (id: string | null) => void;
  /** Content of the "GitHub issue" row (link + Unlink, or "Create GitHub issue"). */
  github?: ReactNode;
  error?: Error | null;
}

/**
 * Task properties in the aside of the task page (spec 3.6): Status select, Assignee (+ Unassign), Blocked by
 * (+ Add dependency), Blocks, Milestone, GitHub issue and Updated, as rows divided by hairlines. Pure: every
 * change goes through a callback, so it renders statically in tests.
 */
export function PropertyCard({
  task,
  now,
  pending = false,
  milestones,
  dependencyCandidates,
  onStatusChange,
  onUnassign,
  onAddDependency,
  onRemoveDependency,
  onMilestoneChange,
  github,
  error,
}: PropertyCardProps) {
  const [addingDep, setAddingDep] = useState(false);
  const agent = task.assignedAgent;
  const state = agent ? agentState(agent, now) : null;
  const knownMilestone = milestones.some((m) => m.id === task.milestoneId);
  const showMilestone = milestones.length > 0 || !!task.milestoneId;

  return (
    <div className={`${card} px-4 py-1.5`} data-testid="property-card">
      <Row
        label={
          <label htmlFor="task-status" className="text-muted">
            Status
          </label>
        }
      >
        <select
          id="task-status"
          className={`${input} w-auto py-1.5 font-semibold ${STATUS_TEXT[task.status]}`}
          value={task.status}
          disabled={pending}
          onChange={(e) => onStatusChange(e.target.value as Status)}
        >
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {statusLabel(s)}
            </option>
          ))}
        </select>
      </Row>

      <Row label={<span className="text-muted">Assignee</span>}>
        {agent && state ? (
          <span className="flex min-w-0 items-center gap-2">
            <LiveDot state={state} title={agentStateTitle(agent, now)} />
            <strong className={`truncate font-semibold ${state === 'stale' ? 'text-muted' : ''}`}>{agent.name}</strong>
            {state === 'stale' && <span className="text-xs text-red-text">stale</span>}
            <button
              type="button"
              className="px-1 text-xs text-muted underline underline-offset-2 hover:text-red-text disabled:cursor-not-allowed disabled:opacity-50"
              disabled={pending}
              title="Remove the assignee (status is kept); any agent can then claim the task"
              onClick={onUnassign}
            >
              Unassign
            </button>
          </span>
        ) : (
          <span className="text-muted">Unassigned</span>
        )}
      </Row>

      <Row label={<span className="text-muted">Blocked by</span>} align="start">
        <div className="flex min-w-0 flex-col items-end gap-1">
          {task.blockedByTasks.length === 0 && !addingDep && <span className="text-muted">none</span>}
          {task.blockedByTasks.map((t) => (
            <span key={t.id} className="flex min-w-0 items-center gap-1.5">
              {t.status === 'done' ? (
                <span className="font-bold text-green" title="Done">
                  ✓
                </span>
              ) : (
                <Dot tone={STATUS_DOT[t.status]} title={statusLabel(t.status)} />
              )}
              <TaskLink projectId={task.projectId} task={t} />
              <button
                type="button"
                className="rounded px-1 text-xs text-muted hover:bg-red-bg hover:text-red-text disabled:opacity-50"
                aria-label={`Remove dependency ${t.title}`}
                title="Remove dependency"
                disabled={pending}
                onClick={() => onRemoveDependency(t.id)}
              >
                ×
              </button>
            </span>
          ))}
          {addingDep ? (
            <select
              aria-label="Add dependency"
              className={`${input} w-auto max-w-[16rem] py-1 text-xs`}
              value=""
              autoFocus
              disabled={pending}
              onChange={(e) => {
                if (e.target.value) onAddDependency(e.target.value);
                setAddingDep(false);
              }}
              onBlur={() => setAddingDep(false)}
            >
              <option value="">Choose a task...</option>
              {dependencyCandidates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title} ({statusLabel(t.status)})
                </option>
              ))}
            </select>
          ) : (
            dependencyCandidates.length > 0 && (
              <button type="button" className={`${btnLink} text-xs`} disabled={pending} onClick={() => setAddingDep(true)}>
                Add dependency
              </button>
            )
          )}
        </div>
      </Row>

      {task.blocks.length > 0 && (
        <Row label={<span className="text-muted">Blocks</span>} align="start">
          <div className="flex min-w-0 flex-col items-end gap-1">
            {task.blocks.map((t) => (
              <TaskLink key={t.id} projectId={task.projectId} task={t} />
            ))}
          </div>
        </Row>
      )}

      {showMilestone && (
        <Row
          label={
            <label htmlFor="task-milestone" className="text-muted">
              Milestone
            </label>
          }
        >
          <select
            id="task-milestone"
            className={`${input} w-auto max-w-[14rem] py-1.5`}
            value={task.milestoneId ?? ''}
            disabled={pending}
            onChange={(e) => onMilestoneChange(e.target.value || null)}
          >
            <option value="">None</option>
            {milestones.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
            {task.milestoneId && !knownMilestone && <option value={task.milestoneId}>Unknown milestone</option>}
          </select>
        </Row>
      )}

      {github !== undefined && <Row label={<span className="text-muted">GitHub issue</span>}>{github}</Row>}

      <Row label={<span className="text-muted">Updated</span>}>
        <time dateTime={task.updatedAt} title={new Date(task.updatedAt).toLocaleString()}>
          {timeAgo(task.updatedAt, now)}
        </time>
      </Row>

      {error && (
        <p role="alert" className="py-2 text-sm text-red-text">
          {error.message}
        </p>
      )}
    </div>
  );
}
