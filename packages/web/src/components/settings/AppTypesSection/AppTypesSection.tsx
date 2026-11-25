import type { AppTypeWithCount } from '@awm/shared';
import { useAppTypes } from '@/api/queries';
import { EntityListSection } from '@/components/common/EntityListSection';
import { LabelChip } from '@/components/labels/LabelChip';
import { Tip } from '@/components/ui/Tooltip';
import { countLabel } from '@/lib/format';
import { AppTypeForm } from './AppTypeForm';

/**
 * "App types" section of the Settings tab: one row per type (chip · task / milestone counts; click = edit) and
 * "New app type". A task, epic or milestone carries at most one; the board colours cards by it.
 */
export function AppTypesSection({ projectId }: { projectId: string }) {
  const appTypes = useAppTypes(projectId);
  return (
    <EntityListSection<AppTypeWithCount>
      id="app-types"
      title="App types"
      intro="One coloured type per task, epic or milestone (e.g. UI, Server). Tasks inherit the nearest typed epic's, else their milestone's. Cards and rows take its colour; filter the List and Board by it."
      newLabel="New app type"
      query={appTypes}
      emptyText="No app types yet."
      renderList={(items, edit) => (
        <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
          {items.map((t) => (
            <li key={t.id}>
              <Tip content="Edit app type">
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-bg"
                  onClick={() => edit(t)}
                >
                  <LabelChip label={t} />
                  <span className="shrink-0 text-muted">
                    {countLabel(t.taskCount, 'task')} · {countLabel(t.milestoneCount, 'milestone')}
                  </span>
                </button>
              </Tip>
            </li>
          ))}
        </ul>
      )}
      dialog={{
        title: (target) => (target === 'new' ? 'New app type' : 'Edit app type'),
        render: (t, done) => <AppTypeForm projectId={projectId} appType={t} onDone={done} />,
      }}
    />
  );
}
