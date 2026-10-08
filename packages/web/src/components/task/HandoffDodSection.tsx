import { dodSummary } from '@awm/shared';
import type { Project, TaskDetail } from '@awm/shared';
import { useUpdateTask } from '../../api/queries';
import { card } from '../../lib/ui';
import { HandoffCard } from '../HandoffCard';

/** Placeholder text of the dashed empty state. */
export function handoffPlaceholder(dodItems: number): string {
  const dod =
    dodItems > 0 ? `, and the ${dodItems} Definition of Done item${dodItems === 1 ? '' : 's'} it confirmed` : '';
  return `Filled in by the agent when the task is done: what changed, which files, what remains${dod}.`;
}

/**
 * Definition of done of a done task. With a recorded check: the snapshot as checkboxes (toggling one PATCHes the
 * full confirmed set). Without one while the project has a DoD: the current items as checkboxes (the first toggle
 * records the check).
 */
function DodChecklist({ task, project }: { task: TaskDetail; project?: Project }) {
  const update = useUpdateTask();
  const projectItems = project?.definitionOfDone ?? [];
  const check = task.dodCheck;
  if (!check && projectItems.length === 0) return null;
  const s = dodSummary(check);
  const incomplete = !!s && s.missing.length > 0;
  const confirmedIds = check ? check.items.filter((i) => i.confirmed).map((i) => i.id) : [];
  const rows = check ? check.items : projectItems.map((i) => ({ ...i, confirmed: false }));
  const toggle = (id: string, on: boolean) =>
    update.mutate({
      id: task.id,
      projectId: task.projectId,
      patch: { dodConfirmed: on ? [...confirmedIds, id] : confirmedIds.filter((x) => x !== id) },
    });

  return (
    <div className="flex flex-col gap-2">
      <h3 className={`text-sm font-semibold ${incomplete ? 'text-amber-text' : ''}`}>
        Definition of done{s ? ` ${s.confirmed}/${s.total}` : ''}
      </h3>
      {!check && <p className="text-sm text-muted">No DoD check recorded. Tick the items that were verified.</p>}
      <ul className={`${card} divide-y divide-divider`}>
        {rows.map((item) => (
          <li key={item.id} className="px-4 py-2 text-sm">
            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-accent"
                checked={item.confirmed}
                disabled={update.isPending}
                onChange={(e) => toggle(item.id, e.target.checked)}
              />
              <span className={`break-words ${item.confirmed ? '' : 'text-amber-text'}`}>{item.text}</span>
            </label>
          </li>
        ))}
      </ul>
      {update.error && <p className="text-sm text-red-text">{update.error.message}</p>}
    </div>
  );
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
