import { describe, expect, it, vi } from 'vitest';
import { editorKeyDown, type KeyLike } from './editorKeys';

type Mods = Partial<Pick<KeyLike, 'ctrlKey' | 'metaKey' | 'shiftKey'>>;

function key(k: string, mods: Mods = {}, composing = false) {
  const preventDefault = vi.fn();
  const e: KeyLike = {
    key: k,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...mods,
    preventDefault,
    nativeEvent: { isComposing: composing },
  };
  return { e, preventDefault };
}

describe('editorKeyDown', () => {
  it('mod+enter (default): Ctrl/Cmd+Enter saves, plain Enter does not', () => {
    const onSave = vi.fn();
    const handle = editorKeyDown({ onSave });
    const plain = key('Enter');
    handle(plain.e);
    expect(onSave).not.toHaveBeenCalled();
    expect(plain.preventDefault).not.toHaveBeenCalled();
    const ctrl = key('Enter', { ctrlKey: true });
    handle(ctrl.e);
    handle(key('Enter', { metaKey: true }).e);
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(ctrl.preventDefault).toHaveBeenCalled();
  });

  it('enter: Enter saves unless Shift is held or an IME is composing', () => {
    const onSave = vi.fn();
    const handle = editorKeyDown({ onSave, save: 'enter' });
    handle(key('Enter', { shiftKey: true }).e);
    handle(key('Enter', {}, true).e);
    expect(onSave).not.toHaveBeenCalled();
    handle(key('Enter').e);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('Escape cancels; other keys and missing callbacks are left alone', () => {
    const onCancel = vi.fn();
    const handle = editorKeyDown({ onCancel });
    const esc = key('Escape');
    handle(esc.e);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(esc.preventDefault).toHaveBeenCalled();
    const save = key('Enter', { ctrlKey: true });
    handle(save.e);
    expect(save.preventDefault).not.toHaveBeenCalled();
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
