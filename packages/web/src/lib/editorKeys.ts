/** Submit / cancel keys of inline editors and chat inputs (one implementation instead of a handler per editor). */

export interface EditorKeyOptions {
  /** Enter without Shift submits (IME composition ignored); leave it out in multi-line fields, where Enter is a new line. */
  onSave?: () => void;
  onCancel?: () => void;
  /** preventDefault on handled keys (default true). */
  preventDefault?: boolean;
}

/** The parts of a DOM or React keyboard event the handler reads (React events carry `nativeEvent`). */
export type KeyLike = Pick<KeyboardEvent, 'key' | 'shiftKey' | 'preventDefault'> & {
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
};

/**
 * `onKeyDown` handler: Escape calls `onCancel`; Enter without Shift calls `onSave`. Keys without a callback are left
 * alone (no preventDefault).
 */
export function editorKeyDown(opts: EditorKeyOptions): (e: KeyLike) => void {
  const { onSave, onCancel, preventDefault = true } = opts;
  return (e) => {
    let handler: (() => void) | undefined;
    if (e.key === 'Escape') {
      handler = onCancel;
    } else if (e.key === 'Enter') {
      const composing = e.nativeEvent?.isComposing === true || e.isComposing === true;
      if (!e.shiftKey && !composing) handler = onSave;
    }
    if (!handler) return;
    if (preventDefault) e.preventDefault();
    handler();
  };
}
