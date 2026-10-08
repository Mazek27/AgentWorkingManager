/** Save / cancel keys of inline editors and text areas (one implementation instead of a handler per editor). */

export interface EditorKeyOptions {
  onSave?: () => void;
  onCancel?: () => void;
  /** 'mod+enter' (default): Ctrl/Cmd+Enter saves; 'enter': Enter without Shift saves (IME composition ignored). */
  save?: 'enter' | 'mod+enter';
  /** preventDefault on handled keys (default true). */
  preventDefault?: boolean;
}

/** The parts of a DOM or React keyboard event the handler reads (React events carry `nativeEvent`). */
export type KeyLike = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'preventDefault'> & {
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
};

/**
 * `onKeyDown` handler: Escape calls `onCancel`; the save key (see `save`) calls `onSave`. Keys without a callback
 * are left alone (no preventDefault).
 */
export function editorKeyDown(opts: EditorKeyOptions): (e: KeyLike) => void {
  const { onSave, onCancel, save = 'mod+enter', preventDefault = true } = opts;
  return (e) => {
    let handler: (() => void) | undefined;
    if (e.key === 'Escape') {
      handler = onCancel;
    } else if (e.key === 'Enter') {
      const composing = e.nativeEvent?.isComposing === true || e.isComposing === true;
      const isSave = save === 'enter' ? !e.shiftKey && !composing : e.ctrlKey || e.metaKey;
      if (isSave) handler = onSave;
    }
    if (!handler) return;
    if (preventDefault) e.preventDefault();
    handler();
  };
}
