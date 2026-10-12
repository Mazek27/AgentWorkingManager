import { describe, expect, it, vi } from 'vitest';
import { editorKeyDown, type KeyLike } from './editorKeys';

function key(k: string, shiftKey = false, composing = false) {
  const preventDefault = vi.fn();
  const e: KeyLike = { key: k, shiftKey, preventDefault, nativeEvent: { isComposing: composing } };
  return { e, preventDefault };
}

describe('editorKeyDown', () => {
  it('Enter saves unless Shift is held or an IME is composing', () => {
    const onSave = vi.fn();
    const handle = editorKeyDown({ onSave });
    handle(key('Enter', true).e);
    handle(key('Enter', false, true).e);
    expect(onSave).not.toHaveBeenCalled();
    const enter = key('Enter');
    handle(enter.e);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(enter.preventDefault).toHaveBeenCalled();
  });

  it('Escape cancels; other keys and missing callbacks are left alone', () => {
    const onCancel = vi.fn();
    const handle = editorKeyDown({ onCancel });
    const esc = key('Escape');
    handle(esc.e);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(esc.preventDefault).toHaveBeenCalled();
    const enter = key('Enter');
    handle(enter.e);
    expect(enter.preventDefault).not.toHaveBeenCalled();
    const a = key('a');
    handle(a.e);
    expect(a.preventDefault).not.toHaveBeenCalled();
  });

  it('preventDefault: false keeps the default action', () => {
    const onCancel = vi.fn();
    const esc = key('Escape');
    editorKeyDown({ onCancel, preventDefault: false })(esc.e);
    expect(onCancel).toHaveBeenCalled();
    expect(esc.preventDefault).not.toHaveBeenCalled();
  });
});
