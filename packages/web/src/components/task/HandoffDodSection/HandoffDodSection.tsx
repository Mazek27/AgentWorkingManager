import type { Project } from '@awm/shared';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { HandoffActions } from '@/components/task/HandoffActions';
import { HandoffCard } from '@/components/task/HandoffCard';
import { HandoffRelay } from '@/components/task/HandoffRelay';
import { TaskSection } from '@/components/task/TaskSection';
import { countLabel } from '@/lib/format';
import { DodChecklist } from './DodChecklist';

/** Placeholder text of the dashed empty state. */
export function handoffPlaceholder(dodItems: number): string {
  const dod = dodItems > 0 ? `, and the ${countLabel(dodItems, 'Definition of Done item')} it confirmed` : '';
  return `Filled in by the agent when the task is done: what changed, which files, what remains${dod}.`;
}

/**
 * "Handoff and Definition of Done" (spec 3.6): a dashed placeholder while the task is open and has no handoff;
 * otherwise the handoff summary (titled "Previous handoff" on a task that is not done, "No handoff written." on a
 * done task without one) and, for done tasks, the DoD checklist.
 */
export function HandoffDodSection({ task, project }: { task: TaskDetail; project?: Project }) {
  const done = task.status === 'done';
  const dodItems = project?.definitionOfDone?.length ?? 0;
  const empty = !done && !task.summary;
  return (
    <TaskSection headingId="handoff-heading" title="Handoff and Definition of Done">
      {empty ? (
        <div className="flex flex-col gap-4">
          <HandoffRelay taskId={task.id} />
          <p className="rounded-card border border-dashed border-dot-idle px-4 py-3.5 text-sm text-muted">
            {handoffPlaceholder(dodItems)}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {task.summary ? (
            <div className="flex flex-col gap-2">
              {!done && task.status !== 'in_review' && <h3 className="text-sm font-semibold">Previous handoff</h3>}
              <HandoffRelay taskId={task.id} />
              <HandoffCard
                summary={task.summary}
                project={project}
                taskId={task.id}
                footer={(view) => <HandoffActions task={task} {...view} />}
              />
            </div>
          ) : (
            <>
              <HandoffRelay taskId={task.id} />
              <p className="text-sm text-muted">No handoff written.</p>
            </>
          )}
          {done && <DodChecklist task={task} project={project} />}
        </div>
      )}
    </TaskSection>
  );
}
