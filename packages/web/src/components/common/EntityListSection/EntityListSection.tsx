import type { ReactNode } from 'react';
import { useEditDialog } from '@/hooks/useEditDialog';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent } from '@/components/ui/Dialog';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard, type SectionCardPadding } from '@/components/common/SectionCard';

export interface EntityListQuery<T> {
  data?: T[];
  isPending: boolean;
  error: Error | null;
}

export interface EntityListSectionProps<T extends { id: string }> {
  id?: string;
  /** Heading id when there is no `id` (else `h-<id>`). */
  headingId?: string;
  title: ReactNode;
  intro?: ReactNode;
  /** Label of the header button that opens the create form ("New milestone"). */
  newLabel: string;
  newVariant?: 'secondary' | 'primary';
  query: EntityListQuery<T>;
  /** Shown (muted) when the list is empty. */
  emptyText: ReactNode;
  /** Text before the load error message. */
  loadErrorTitle?: string;
  /** The list; `edit(item)` opens the edit form. */
  renderList: (items: T[], edit: (item: T) => void) => ReactNode;
  /** Below the list (e.g. a pager). */
  footer?: ReactNode;
  dialog: {
    title: (target: 'new' | T) => string;
    wide?: boolean;
    /** The form (`item` null = create); call `done()` to close. Remounted per target. */
    render: (item: T | null, done: () => void) => ReactNode;
  };
  /** Card padding; `none` = full-bleed body (the list brings its own row padding and hairlines; the loading / error / empty states get `px-5 pb-5`; the list and the footer sit flush). */
  padding?: SectionCardPadding;
  className?: string;
}

/**
 * A `SectionCard` listing entities (Milestones, Templates, Webhooks): header button "New ...", loading / error /
 * empty states, the list, and one create / edit dialog keyed by the target (`useEditDialog`).
 */
export function EntityListSection<T extends { id: string }>({
  id,
  headingId,
  title,
  intro,
  newLabel,
  newVariant = 'secondary',
  query,
  emptyText,
  loadErrorTitle,
  renderList,
  footer,
  dialog,
  padding,
  className,
}: EntityListSectionProps<T>) {
  const edit = useEditDialog<T>();
  const items = query.data;
  const states = (
    <>
      {query.isPending && <Loading />}
      <MutationError error={query.error} prefix={loadErrorTitle ? `${loadErrorTitle}: ` : ''} />
      {items && items.length === 0 && <p className="text-sm text-muted">{emptyText}</p>}
    </>
  );
  return (
    <SectionCard
      id={id}
      headingId={headingId}
      title={title}
      intro={intro}
      padding={padding}
      className={className}
      action={
        <Button variant={newVariant} onClick={edit.openNew}>
          {newLabel}
        </Button>
      }
    >
      {padding === 'none' ? <div className="flex flex-col gap-3 px-5 pb-5 empty:hidden">{states}</div> : states}
      {padding === 'none' ? (
        // One block so the section's gap does not open a band between the last row and the footer's hairline.
        <div>
          {items && items.length > 0 && renderList(items, edit.openEdit)}
          {footer}
        </div>
      ) : (
        <>
          {items && items.length > 0 && renderList(items, edit.openEdit)}
          {footer}
        </>
      )}
      <Dialog {...edit.dialogProps}>
        {edit.target !== null && (
          <DialogContent title={dialog.title(edit.target)} size={dialog.wide ? 'wide' : 'default'}>
            <div key={edit.key}>{dialog.render(edit.item, edit.close)}</div>
          </DialogContent>
        )}
      </Dialog>
    </SectionCard>
  );
}
