import type { Project, Subtask, SubtaskStatus } from '@awm/shared';
import { useState } from 'react';
import { DragHandle } from '@/components/common/DragHandle';
import { InlineText } from '@/components/common/InlineText';
import { EstimateChip } from '@/components/tasks/EstimateChip';
import { Badge } from '@/components/ui/Badge';
import { Tip } from '@/components/ui/Tooltip';
import { countLabel } from '@/lib/format';
import { linkCountText } from '@/lib/links/links';
import { statusLabel } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';
import { SubtaskDetails } from './SubtaskDetails';
import { SubtaskEffortChip } from './SubtaskEffortChip';
import { SubtaskModelChip } from './SubtaskModelChip';

export interface SubtaskRowProps {
  subtask: Subtask;
  projectId: string;
  /** For file/commit link targets (rootPath, repoUrl). */
  project?: Project;
  onStatusChange: (status: SubtaskStatus) => void;
  /** Saves a new title (never blank). */
  onRename: (title: string) => void;
  /** Asks the parent to confirm and delete. */
  onDelete: () => void;
  /** The task is in the trash: no inline title editing (the page disables the buttons). */
  readOnly?: boolean;
  /** Note entries of the subtask among those TaskDetail embeds (marks Details as having content). */
  entryCount?: number;
  /** Actual minutes of the subtask (`TaskDetail.subtaskActualMinutes`), null = none. */
  actualMinutes?: number | null;
}

/**
 * A subtask of the task page (spec 3.6): a 16px checkbox toggles done, in-progress rows are highlighted with an
 * "In progress" badge, then the chips on the right in the order model, estimate (`est S · 12m`) and measured effort, then Details; the status
 * and estimate selects, Move to trash, notes and the commit / file links live in the expanded details.
 */
export function SubtaskRow({
  subtask,
  projectId,
  project,
  onStatusChange,
  onRename,
  onDelete,
  readOnly = false,
  entryCount = 0,
  actualMinutes = null,
}: SubtaskRowProps) {
  const [expanded, setExpanded] = useState(false);
  const { status } = subtask;
  const done = status === 'done';
  const inProgress = status === 'in_progress';
  const linkCount = linkCountText(subtask);
  const contents = [entryCount > 0 ? countLabel(entryCount, 'note entry', 'note entries') : '', linkCount]
    .filter(Boolean)
    .join(' · ');
  const detailsId = `sub-${subtask.id}-details`;
  const detailsTip = expanded ? 'Hide details' : `Status, notes and links${contents ? ` (${contents})` : ''}`;

  return (
    <div className={inProgress ? 'bg-accent-row' : undefined}>
      <div className="flex flex-wrap items-center gap-2.5 px-4 py-2.5">
        <DragHandle className="-ml-2" />
        <Tip content={done ? 'Done - untick to reopen' : `${statusLabel(status)} - tick to mark done`}>
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-accent"
            checked={done}
            disabled={readOnly}
            aria-label={`Done: ${subtask.title}`}
            onChange={(e) => onStatusChange(e.target.checked ? 'done' : 'todo')}
          />
        </Tip>
        <div className="min-w-0 flex-1 basis-40">
          <InlineText
            value={subtask.title}
            required
            maxLength={300}
            label="Subtask title"
            activation="dblclick"
            editButton
            disabled={readOnly}
            onSave={(title) => {
              if (title) onRename(title);
            }}
            className={cn('break-words text-[13px]', done ? 'text-muted line-through' : inProgress && 'font-semibold')}
            inputClassName="py-0.5"
          />
        </div>
        {/* One group, so a narrow page moves the chips under the title instead of squeezing it. */}
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2.5">
          {inProgress && (
            <Badge tone="accent" semantic dot="accent">
              In progress
            </Badge>
          )}
          {status === 'blocked' && (
            <Badge tone="amber" semantic dot="amber">
              Blocked
            </Badge>
          )}
          <SubtaskModelChip model={subtask.model} />
          <EstimateChip estimate={subtask.estimate} actualMinutes={actualMinutes} />
          <SubtaskEffortChip effort={subtask.effort} plannedModel={subtask.model} />
          <Tip content={detailsTip}>
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              aria-controls={detailsId}
              className={cn(
                'shrink-0 text-xs hover:text-fg',
                subtask.notes || contents ? 'text-accent-text' : 'text-muted',
              )}
            >
              {expanded ? 'Hide' : 'Details'}
            </button>
          </Tip>
        </div>
      </div>
      {expanded && (
        <SubtaskDetails
          id={detailsId}
          subtask={subtask}
          projectId={projectId}
          project={project}
          readOnly={readOnly}
          onStatusChange={onStatusChange}
          onDelete={onDelete}
        />
      )}
    </div>
  );
}
