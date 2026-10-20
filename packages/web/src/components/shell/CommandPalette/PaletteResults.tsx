import type { SearchHit } from '@awm/shared';
import { AgentDot } from '@/components/common/AgentDot';
import { RelativeTime } from '@/components/common/RelativeTime';
import { StatusBadge } from '@/components/common/StatusBadge';
import { AgentIdleBadge } from '@/components/tasks/AgentIdleBadge';
import { DueChip } from '@/components/tasks/DueChip';
import { NeedsInputBadge } from '@/components/tasks/NeedsInputBadge';
import { OrphanedPill } from '@/components/tasks/OrphanedPill';
import { Badge } from '@/components/ui/Badge';
import { selectedRowClass } from '@/components/ui/Card';
import { Icon } from '@/components/ui/Icon';
import { Tip } from '@/components/ui/Tooltip';
import { useScrollIntoViewWhen } from '@/hooks/useScrollIntoViewWhen';
import { useTick } from '@/hooks/useTick';
import { agentState } from '@/lib/agents/agents';
import {
  type AlertSource,
  alertSource,
  firstAlert,
  type PaletteGroup,
  type PaletteItem,
  plainText,
} from '@/lib/nav/search';
import { localToday } from '@/lib/tasks/dueDate';
import { cn } from '@/lib/utils';
import { MarkedText } from './MarkedText';

/** Id of the option element of `key` (the input's `aria-activedescendant`). */
export const optionId = (key: string) => `palette-option-${key.replace(/[^A-Za-z0-9_-]/g, '_')}`;

/** What a hit row shows as its first line when the hit has no title of its own. */
function hitHeading(hit: SearchHit): string {
  if (hit.kind === 'comment') return `Comment by ${hit.fromName ?? 'someone'} on ${hit.taskTitle ?? 'a task'}`;
  if (hit.kind === 'field') return `Field on ${hit.taskTitle ?? 'a task'}`;
  if (hit.title) return hit.title;
  if (hit.kind === 'message') return `Message from ${hit.fromName ?? 'the human'}`;
  if (hit.kind === 'project_notes') return 'Project notes';
  return hit.taskTitle ?? '';
}

/** The grey third line: project, and the parent task for hits inside a task (a task row shows `archived` as a chip). */
function hitContext(hit: SearchHit): string {
  const inTask =
    hit.kind === 'subtask' ||
    hit.kind === 'note' ||
    hit.kind === 'handoff' ||
    hit.kind === 'document' ||
    hit.kind === 'comment';
  return [
    hit.projectName,
    inTask && hit.title ? hit.taskTitle : null,
    hit.archived && hit.kind !== 'task' ? 'archived' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

const STATE_WORD = { live: 'Live', idle: 'Idle', stale: 'Stale' } as const;

/** The single alert chip of a task row (Alert family components). */
function RowAlert({ task, now }: { task: AlertSource; now: number }) {
  switch (firstAlert(task, localToday(now), now)) {
    case 'needs_input':
      return <NeedsInputBadge count={task.openQuestions} />;
    case 'orphaned':
      return <OrphanedPill task={task} />;
    case 'overdue':
      return <DueChip task={task} only="alert" />;
    case 'agent_idle':
      return task.assignedAgent ? <AgentIdleBadge agent={task.assignedAgent} now={now} /> : null;
    default:
      return null;
  }
}

function Row({
  item,
  active,
  alertTask,
  now,
  onPick,
  onHover,
}: {
  item: PaletteItem;
  active: boolean;
  alertTask?: AlertSource;
  now: number;
  onPick(): void;
  onHover(): void;
}) {
  const ref = useScrollIntoViewWhen<HTMLDivElement>(active);
  const hit = item.type === 'hit' ? item.hit : null;
  const context = hit ? hitContext(hit) : '';
  return (
    <div
      ref={ref}
      id={optionId(item.key)}
      role="option"
      aria-selected={active}
      aria-label={
        hit
          ? plainText(hitHeading(hit))
          : item.type === 'project'
            ? item.project.name
            : item.type === 'agent'
              ? item.agent.name
              : undefined
      }
      // Keep the focus in the input: a click only picks.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
      onMouseMove={onHover}
      className={cn(
        'flex cursor-pointer items-start gap-2 rounded-ctl px-2.5 py-1.5',
        active && cn('bg-bg', selectedRowClass),
      )}
    >
      {item.type === 'project' ? (
        <div className="min-w-0 flex-1 truncate text-sm font-medium">{item.project.name}</div>
      ) : item.type === 'agent' ? (
        <>
          <Icon name="person" className="mt-0.5 shrink-0 text-muted" />
          <div className="min-w-0 flex-1 truncate text-sm font-medium">{item.agent.name}</div>
          <div className="flex shrink-0 items-center gap-1.5 text-xs font-semibold">
            <AgentDot agent={item.agent} now={now} />
            <span className={agentState(item.agent, now) === 'live' ? 'text-green-text' : 'text-muted'}>
              {STATE_WORD[agentState(item.agent, now)]}
            </span>
          </div>
        </>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline gap-1.5 truncate text-sm">
              {hit!.taskKey && (
                <span data-task-key className="shrink-0 font-mono text-xs text-muted">
                  {hit!.taskKey}
                </span>
              )}
              <span className="min-w-0 truncate">
                <MarkedText text={hitHeading(hit!)} />
              </span>
            </div>
            {hit!.snippet && (
              <div className="truncate text-xs text-fg-body">
                <MarkedText text={hit!.snippet} />
              </div>
            )}
            {/* The context truncates, the date keeps its own slot so a long project / task name cannot hide it. */}
            <div className="flex min-w-0 text-[11px] text-muted">
              {context && <span className="min-w-0 truncate">{context}</span>}
              {hit!.date && (
                <span data-hit-date className="shrink-0 whitespace-pre">
                  {context && ' · '}
                  <RelativeTime iso={hit!.date} now={now} format="compact" />
                </span>
              )}
            </div>
          </div>
          {/* Right edge: the one Alert chip, Meta `archived` (task rows), then the State chip; stacked at phone width so the title keeps room. */}
          {(hit!.kind === 'task' && hit!.archived) || hit!.taskStatus || alertTask || typeof hit!.score === 'number' ? (
            <div className="mt-0.5 flex shrink-0 flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-1.5">
              {alertTask && <RowAlert task={alertTask} now={now} />}
              {hit!.kind === 'task' && hit!.archived && <Badge tone="neutral">archived</Badge>}
              {hit!.taskStatus && <StatusBadge status={hit!.taskStatus} />}
              {typeof hit!.score === 'number' && (
                <Tip content="Relevance (hybrid ranking)">
                  <Badge mono ring tone="neutral" data-score>
                    {hit!.score.toFixed(3)}
                  </Badge>
                </Tip>
              )}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

export interface PaletteResultsProps {
  groups: PaletteGroup[];
  activeKey: string | null;
  onPick(item: PaletteItem): void;
  onHover(key: string): void;
}

/** The grouped result list (`role="listbox"`); the input drives the active row (`aria-activedescendant`). */
export function PaletteResults({ groups, activeKey, onPick, onHover }: PaletteResultsProps) {
  const now = useTick(60_000);
  return (
    <div id="palette-results" role="listbox" aria-label="Search results" className="flex flex-col gap-2">
      {groups.map((g) => (
        <div key={g.label} role="group" aria-label={g.label}>
          <div className="px-2.5 pb-0.5 text-[11px] font-semibold tracking-wide text-muted uppercase">{g.label}</div>
          {g.items.map((item) => (
            <Row
              key={item.key}
              item={item}
              now={now}
              alertTask={item.type === 'hit' ? alertSource(item.hit) : undefined}
              active={item.key === activeKey}
              onPick={() => onPick(item)}
              onHover={() => onHover(item.key)}
            />
          ))}
        </div>
      ))}
    </div>
  );
}
