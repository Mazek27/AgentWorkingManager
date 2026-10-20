import { type SavedView, ViewName, type ViewQuery, type ViewTab } from '@awm/shared';
import { type FormEvent, useState } from 'react';
import { useCreateView, useUpdateView } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { NameField } from '@/components/common/NameField';
import { Button } from '@/components/ui/Button';
import { Toggle } from '@/components/ui/Toggle';
import { isConflict } from '@/lib/common/errors';

export interface SaveViewFormProps {
  projectId: string;
  /** The tab and filter params to save (create only). */
  tab: ViewTab;
  query: ViewQuery;
  /** A view to rename; null = save a new one. */
  view: SavedView | null;
  onDone: () => void;
}

/**
 * Body of the "Save view" / "Rename view" dialog: the name (a taken name, 409, is shown under it) and, when saving,
 * "Open by default". Saving stores the current tab and the filter params of the page.
 */
export function SaveViewForm({ projectId, tab, query, view, onDone }: SaveViewFormProps) {
  const create = useCreateView(projectId);
  const update = useUpdateView(projectId);
  const [name, setName] = useState(view?.name ?? '');
  const [isDefault, setIsDefault] = useState(false);
  const mutation = view ? update : create;
  const trimmed = name.trim();
  const valid = ViewName.safeParse(name).success;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    if (view) update.mutate({ id: view.id, patch: { name: trimmed } }, { onSuccess: onDone });
    else create.mutate({ name: trimmed, tab, query, isDefault }, { onSuccess: onDone });
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <NameField
        id="view-name"
        value={name}
        onChange={setName}
        maxLength={60}
        placeholder="Urgent bugs"
        error={mutation.error}
      />
      {!view && (
        <Toggle pressed={isDefault} onPressedChange={setIsDefault}>
          Open by default
        </Toggle>
      )}
      {!isConflict(mutation.error) && <MutationError error={mutation.error} />}
      <div className="flex justify-end gap-2">
        <Button onClick={onDone}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={!valid || mutation.isPending}>
          {view ? 'Rename' : 'Save view'}
        </Button>
      </div>
    </form>
  );
}
