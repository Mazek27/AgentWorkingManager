import type { LabelWithCount } from '@awm/shared';
import { useLabels } from '@/api/queries';
import { countLabel } from '@/lib/format';
import { EntityListSection } from '@/components/common/EntityListSection';
import { LabelChip } from '@/components/labels/LabelChip';
import { Tip } from '@/components/ui/Tooltip';
import { LabelForm } from './LabelForm';

/**
 * "Labels" section of the Settings tab: one row per label (chip · task count; click = edit) and "New label"; the
 * create / edit / delete form (`LabelForm`) opens in a dialog. Updates live via `label.changed` / `task.changed`.
 */
export function LabelsSection({ projectId }: { projectId: string }) {
  const labels = useLabels(projectId);
  return (
    <EntityListSection<LabelWithCount>
      id="labels"
      title="Labels"
      intro="Coloured tags; a task can carry several. Filter the List and Board by label; agents pass labels to create_task / update_task."
      newLabel="New label"
      query={labels}
      emptyText="No labels yet."
      renderList={(items, edit) => (
        <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {items.map((l) => (
            <li key={l.id}>
              <Tip content="Edit label">
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-bg"
                  onClick={() => edit(l)}
                >
                  <LabelChip label={l} />
                  <span className="shrink-0 text-muted">{countLabel(l.taskCount, 'task')}</span>
                </button>
              </Tip>
            </li>
          ))}
        </ul>
      )}
      dialog={{
        title: (target) => (target === 'new' ? 'New label' : 'Edit label'),
        render: (label, done) => <LabelForm projectId={projectId} label={label} onDone={done} />,
      }}
    />
  );
}
