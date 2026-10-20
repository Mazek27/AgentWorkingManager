import type { CustomFieldWithCount } from '@awm/shared';
import { useDeleteField, useFields, useUpdateField } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { EntityListSection } from '@/components/common/EntityListSection';
import { MutationError } from '@/components/common/MutationError';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tip } from '@/components/ui/Tooltip';
import { useConfirm } from '@/hooks/useConfirm';
import { countLabel } from '@/lib/format';
import { cn } from '@/lib/utils';
import { FieldForm } from './FieldForm';
import { FIELD_FLAGS, FIELD_TYPE_LABELS } from './fieldTypes';

/** Text of the delete confirmation: how many tasks lose their value. */
export function fieldDeleteText(field: Pick<CustomFieldWithCount, 'name' | 'taskCount'>): string {
  return `Delete field "${field.name}"? Its values on ${countLabel(field.taskCount, 'task')} are removed.`;
}

/** Live fields in position order, then the archived ones (muted, last). */
export function orderFields(fields: readonly CustomFieldWithCount[]): CustomFieldWithCount[] {
  const byPos = [...fields].sort((a, b) => a.position - b.position);
  return [...byPos.filter((f) => !f.archivedAt), ...byPos.filter((f) => f.archivedAt)];
}

function FieldRow({
  projectId,
  field,
  prev,
  next,
  onEdit,
}: {
  projectId: string;
  field: CustomFieldWithCount;
  /** The live neighbours (for Move up / down); null at the ends and for archived rows. */
  prev: CustomFieldWithCount | null;
  next: CustomFieldWithCount | null;
  onEdit: () => void;
}) {
  const update = useUpdateField();
  const remove = useDeleteField();
  const confirm = useConfirm();
  const archived = field.archivedAt !== null;
  const move = (to: CustomFieldWithCount) =>
    update.mutate({ id: field.id, projectId, patch: { position: to.position } });
  return (
    <li className={cn('flex flex-wrap items-center gap-2 px-3.5 py-2.5', archived && 'bg-bg text-muted')}>
      <Tip content="Edit field">
        <button type="button" className="min-w-0 truncate text-left font-medium hover:underline" onClick={onEdit}>
          {field.name}
        </button>
      </Tip>
      <Badge tone="neutral">{FIELD_TYPE_LABELS[field.type]}</Badge>
      {archived && (
        <Badge tone="neutral" className="text-muted">
          archived
        </Badge>
      )}
      {FIELD_FLAGS.filter((f) => field[f.key]).map((f) => (
        <Badge key={f.key} tone="accent">
          {f.label}
        </Badge>
      ))}
      <span className="ml-auto shrink-0 text-muted">{countLabel(field.taskCount, 'task')}</span>
      <span className="flex shrink-0 items-center gap-1">
        {!archived && (
          <>
            <Tip content="Move up">
              <Button
                size="xs"
                aria-label={`Move ${field.name} up`}
                disabled={!prev || update.isPending}
                onClick={() => prev && move(prev)}
              >
                Up
              </Button>
            </Tip>
            <Tip content="Move down">
              <Button
                size="xs"
                aria-label={`Move ${field.name} down`}
                disabled={!next || update.isPending}
                onClick={() => next && move(next)}
              >
                Down
              </Button>
            </Tip>
          </>
        )}
        <Button size="xs" onClick={onEdit}>
          Edit
        </Button>
        <Button
          size="xs"
          disabled={update.isPending}
          onClick={() => update.mutate({ id: field.id, projectId, patch: { archived: !archived } })}
        >
          {archived ? 'Unarchive' : 'Archive'}
        </Button>
        {archived && (
          <Button size="xs" variant="danger" onClick={() => confirm.ask()} disabled={remove.isPending}>
            Delete
          </Button>
        )}
      </span>
      <div className="basis-full empty:hidden">
        <MutationError error={update.error} />
      </div>
      {archived && (
        <ConfirmDialog
          {...confirm.dialogProps}
          title="Delete field"
          confirmLabel="Delete"
          pendingLabel="Deleting..."
          mutation={remove}
          onConfirm={() => remove.mutate({ id: field.id, projectId }, { onSuccess: confirm.close })}
        >
          {fieldDeleteText(field)}
        </ConfirmDialog>
      )}
    </li>
  );
}

/**
 * "Custom fields" section of the Settings tab: one row per field (name, type, flag chips, task count; move, edit,
 * archive / unarchive, delete for archived ones) and "New field"; the create / edit form (`FieldForm`) opens in a
 * dialog. Updates live via `field.changed`.
 */
export function FieldsSection({ projectId }: { projectId: string }) {
  const fields = useFields(projectId, { includeArchived: true });
  return (
    <EntityListSection<CustomFieldWithCount>
      id="fields"
      title="Custom fields"
      intro="Typed fields on every task (text, number, date, choice, yes / no). Show them on Board cards and in the List, filter by them; agents set them with set_field."
      newLabel="New field"
      query={fields}
      emptyText="No custom fields yet."
      renderList={(items, edit) => {
        const ordered = orderFields(items);
        const live = ordered.filter((f) => !f.archivedAt);
        return (
          <ul className="divide-y divide-divider overflow-hidden rounded-board border border-divider">
            {ordered.map((f) => {
              const i = live.indexOf(f);
              return (
                <FieldRow
                  key={f.id}
                  projectId={projectId}
                  field={f}
                  prev={i > 0 ? live[i - 1]! : null}
                  next={i >= 0 && i < live.length - 1 ? live[i + 1]! : null}
                  onEdit={() => edit(f)}
                />
              );
            })}
          </ul>
        );
      }}
      dialog={{
        title: (target) => (target === 'new' ? 'New field' : 'Edit field'),
        wide: true,
        render: (field, done) => <FieldForm projectId={projectId} field={field} onDone={done} />,
      }}
    />
  );
}
