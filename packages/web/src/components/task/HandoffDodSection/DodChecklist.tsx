import { type DodCheckItem, dodSummary, type Project } from '@awm/shared';
import { useUpdateTask } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { MutationError } from '@/components/common/MutationError';
import { Card } from '@/components/ui/Card';
import { cn } from '@/lib/utils';

/**
 * Definition of done of a done task. With a recorded check: the snapshot as checkboxes (toggling one PATCHes the
 * full confirmed set). Without one while the project has a DoD: the current items as checkboxes (the first toggle
 * records the check).
 */
export function DodChecklist({ task, project }: { task: TaskDetail; project?: Project }) {
  const update = useUpdateTask();
  const projectItems = project?.definitionOfDone ?? [];
  const check = task.dodCheck;
  if (!check && projectItems.length === 0) return null;
  const s = dodSummary(check);
  const incomplete = !!s && s.missing.length > 0;
  const confirmedIds = check ? check.items.filter((i) => i.confirmed).map((i) => i.id) : [];
  const rows: DodCheckItem[] = check ? check.items : projectItems.map((i) => ({ ...i, confirmed: false }));
  const toggle = (id: string, on: boolean) =>
    update.mutate({
      id: task.id,
      projectId: task.projectId,
      patch: { dodConfirmed: on ? [...confirmedIds, id] : confirmedIds.filter((x) => x !== id) },
    });

  return (
    <div className="flex flex-col gap-2">
      <h3 className={cn('text-sm font-semibold', incomplete && 'text-amber-text')}>
        Definition of done{s ? ` ${s.confirmed}/${s.total}` : ''}
      </h3>
      {!check && <p className="text-sm text-muted">No DoD check recorded. Tick the items that were verified.</p>}
      <Card as="ul" className="divide-y divide-divider">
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
              <span className={cn('break-words', !item.confirmed && !item.notApplicable && 'text-amber-text')}>
                {item.text}
                {item.notApplicable && <span className="block text-muted">n/a: {item.notApplicable}</span>}
              </span>
            </label>
          </li>
        ))}
      </Card>
      <MutationError error={update.error} />
    </div>
  );
}
