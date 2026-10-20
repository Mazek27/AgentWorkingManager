import type { SavedView, ViewTab } from '@awm/shared';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useDeleteView, useUpdateView, useViews } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { Button } from '@/components/ui/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { SaveViewDialog } from '@/components/views/SaveViewDialog';
import { useConfirm } from '@/hooks/useConfirm';
import { useDisclosure } from '@/hooks/useDisclosure';
import { matchingView, viewQueryFrom } from '@/lib/nav/views';

const MENU_ITEM = 'block w-full rounded-ctl px-2.5 py-1.5 text-left text-sm text-fg hover:bg-bg disabled:opacity-50';

/**
 * The row above the List / Board filters (CONTRACT "Saved views"): the active view's name (the view whose tab and
 * params equal the page's), "Save view" (stores the current tab + filter params) and, while a view is active, a
 * menu with Rename, Set / Unset default and Delete (confirmed).
 */
export function ViewBar({ projectId, tab }: { projectId: string; tab: ViewTab }) {
  const [params] = useSearchParams();
  const views = useViews(projectId);
  const query = useMemo(() => viewQueryFrom(params), [params]);
  const active = useMemo(() => matchingView(views.data ?? [], tab, params), [views.data, tab, params]);
  const save = useDisclosure();
  const rename = useDisclosure();
  const menu = useDisclosure();
  const del = useConfirm<SavedView>();
  const update = useUpdateView(projectId);
  const remove = useDeleteView(projectId);

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" role="group" aria-label="Saved view">
      {active && (
        <span className="text-[13px] text-muted">
          View: <span className="font-semibold text-fg">{active.name}</span>
          {active.isDefault && <span> (default)</span>}
          <span aria-hidden="true"> · </span>
        </span>
      )}
      <Button variant="link" onClick={save.onOpen}>
        Save view
      </Button>
      {active && (
        <Popover {...menu.dialogProps}>
          <PopoverTrigger asChild>
            <Button size="sm" aria-label={`Manage view ${active.name}`}>
              ...
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-48">
            <button
              type="button"
              className={MENU_ITEM}
              onClick={() => {
                menu.onClose();
                rename.onOpen();
              }}
            >
              Rename
            </button>
            <button
              type="button"
              className={MENU_ITEM}
              disabled={update.isPending}
              onClick={() => {
                menu.onClose();
                update.mutate({ id: active.id, patch: { isDefault: !active.isDefault } });
              }}
            >
              {active.isDefault ? 'Unset default' : 'Set as default'}
            </button>
            <button
              type="button"
              className={`${MENU_ITEM} text-red-text`}
              onClick={() => {
                menu.onClose();
                del.ask(active);
              }}
            >
              Delete
            </button>
          </PopoverContent>
        </Popover>
      )}
      <MutationError error={update.error} prefix="Could not update the view: " size="xs" />

      <SaveViewDialog projectId={projectId} tab={tab} query={query} view={null} {...save.dialogProps} />
      {active && <SaveViewDialog projectId={projectId} tab={tab} query={query} view={active} {...rename.dialogProps} />}
      <ConfirmDialog
        {...del.dialogProps}
        title="Delete view"
        confirmLabel="Delete"
        mutation={remove}
        onConfirm={() => del.target && remove.mutate({ id: del.target.id }, { onSuccess: del.close })}
      >
        Delete view &quot;{del.target?.name}&quot;? Tasks are not affected.
      </ConfirmDialog>
    </div>
  );
}
