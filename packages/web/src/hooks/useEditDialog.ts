import { useCallback, useMemo, useState } from 'react';

/** `null` = closed, `'new'` = create form, otherwise the item being edited. */
export type EditTarget<T> = null | 'new' | T;

/** Derived state of an edit target (pure, for tests). `key` remounts the form when the target changes. */
export function editDialogState<T extends { id: string }>(
  target: EditTarget<T>,
): { item: T | null; isNew: boolean; key: string; open: boolean } {
  if (target === null) return { item: null, isNew: false, key: '', open: false };
  if (target === 'new') return { item: null, isNew: true, key: 'new', open: true };
  return { item: target, isNew: false, key: target.id, open: true };
}

export interface EditDialog<T extends { id: string }> {
  target: EditTarget<T>;
  item: T | null;
  isNew: boolean;
  /** `'new'` or the item id: use as the form's `key`. */
  key: string;
  openNew(): void;
  openEdit(item: T): void;
  close(): void;
  dialogProps: { open: boolean; onOpenChange(open: boolean): void };
}

/** Create / edit dialog of a list (milestones, templates, webhooks): one dialog, the form keyed by the target. */
export function useEditDialog<T extends { id: string }>(): EditDialog<T> {
  const [target, setTarget] = useState<EditTarget<T>>(null);
  const openNew = useCallback(() => setTarget('new'), []);
  const openEdit = useCallback((item: T) => setTarget(item), []);
  const close = useCallback(() => setTarget(null), []);
  return useMemo(() => {
    const s = editDialogState(target);
    return {
      target,
      item: s.item,
      isNew: s.isNew,
      key: s.key,
      openNew,
      openEdit,
      close,
      dialogProps: {
        open: s.open,
        onOpenChange: (next: boolean) => {
          if (!next) close();
        },
      },
    };
  }, [target, openNew, openEdit, close]);
}
