import { useState } from 'react';
import type { Project, Subtask, SubtaskStatus } from '@awm/shared';
import { DragHandle } from '@/components/common/DragHandle';
import { InlineText } from '@/components/common/InlineText';
import { EstimateChip } from '@/components/tasks/EstimateChip';
import { Badge } from '@/components/ui/Badge';
import { Tip } from '@/components/ui/Tooltip';
import { countLabel } from '@/lib/format';
import { linkCountText } from '@/lib/links/links';
import { statusLabel } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';
import { SubtaskCommit } from './SubtaskCommit';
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
 * "In progress" badge, then the chips on the right in the order model, estimate (`est S · 12m`), measured effort and the latest commit link; the status
 * and estimate selects, Move to trash, notes and links live in the expanded details.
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
  const contents = [entryCount > 0 ? countLabel(entryCount, 'note entry', 'note entries') : '', linkCount].filter(Boolean).join(' · ');
  const detailsId = `sub-${subtask.id}-details`;
  const detailsTip = expanded ? 'Hide details' : `Status, notes and links${contents ? ` (${contents})` : ''}`;

  return (
    <div className={inProgress ? 'bg-accent-row' : undefined}>
      <div className="flex items-center gap-3 px-4 py-[11px]">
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
        <div className="min-w-0 flex-1">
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
            className={cn('break-words text-sm', done ? 'text-muted line-through' : inProgress && 'font-semibold')}
            inputClassName="py-0.5"
          />
        </div>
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
        <SubtaskCommit commits={subtask.commits} project={project} />
        <Tip content={detailsTip}>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-controls={detailsId}
            className={cn('shrink-0 text-xs hover:text-fg', subtask.notes || contents ? 'text-accent-text' : 'text-muted')}
          >
            {expanded ? 'Hide' : 'Details'}
          </button>
        </Tip>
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
