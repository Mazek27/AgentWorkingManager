import { useCallback, useMemo, useState } from 'react';

export interface Confirm<T> {
  /** What the open confirmation is about (`true` for a target-less confirm), or null while closed. */
  target: T | null;
  open: boolean;
  /** Open the confirmation (for `useConfirm<T>()` with the item it is about). */
  ask(...args: T extends true ? [] : [target: T]): void;
  close(): void;
  /** Spread on `ConfirmDialog`: `<ConfirmDialog {...c.dialogProps} ...>`. */
  dialogProps: { open: boolean; onOpenChange(open: boolean): void };
}

/**
 * State of a `ConfirmDialog`: `const del = useConfirm<Subtask>(); del.ask(subtask); ... del.target`. Without a type
 * argument `ask()` takes nothing and `target` is `true` while open. Pair with `ConfirmDialog mutation={m}` (resets
 * the mutation on open) and call `close()` in the mutation's `onSuccess`.
 */
export function useConfirm<T = true>(): Confirm<T> {
  const [target, setTarget] = useState<T | null>(null);
  const ask = useCallback((...args: unknown[]) => setTarget((args.length > 0 ? args[0] : true) as T), []);
  const close = useCallback(() => setTarget(null), []);
  const open = target !== null;
  return useMemo(
    () => ({
      target,
      open,
      ask: ask as Confirm<T>['ask'],
      close,
      dialogProps: {
        open,
        onOpenChange: (next: boolean) => {
          if (!next) close();
        },
      },
    }),
    [target, open, ask, close],
  );
}
