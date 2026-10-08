import type { Project, TaskDetail } from '@awm/shared';
import { HandoffCard } from '@/components/task/HandoffCard';
import { DodChecklist } from './DodChecklist';

/** Placeholder text of the dashed empty state. */
export function handoffPlaceholder(dodItems: number): string {
  const dod =
    dodItems > 0 ? `, and the ${dodItems} Definition of Done item${dodItems === 1 ? '' : 's'} it confirmed` : '';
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
    <section aria-labelledby="handoff-heading" className="flex flex-col gap-2.5">
      <h2 id="handoff-heading" className="text-base font-semibold">
        Handoff and Definition of Done
      </h2>
      {empty ? (
        <p className="rounded-card border border-dashed border-dot-idle px-4 py-3.5 text-sm text-muted">{handoffPlaceholder(dodItems)}</p>
      ) : (
        <div className="flex flex-col gap-4">
          {task.summary ? (
            <div className="flex flex-col gap-2">
              {!done && <h3 className="text-sm font-semibold">Previous handoff</h3>}
              <HandoffCard summary={task.summary} />
            </div>
          ) : (
            <p className="text-sm text-muted">No handoff written.</p>
          )}
          {done && <DodChecklist task={task} project={project} />}
        </div>
      )}
    </section>
  );
}
