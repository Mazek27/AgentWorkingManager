import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_EDITOR_PREFS } from '@/lib/links/editor';
import { setEditorPrefs, subscribePrefs, useEditorPrefs } from './useEditorPrefs';

function Probe() {
  const [prefs] = useEditorPrefs();
  return <span>{`${prefs.editor}|${prefs.customTemplate}`}</span>;
}

afterEach(() => setEditorPrefs(DEFAULT_EDITOR_PREFS));

describe('useEditorPrefs', () => {
  it('defaults to VS Code without localStorage (node) and never throws', () => {
    expect(renderToStaticMarkup(<Probe />)).toBe('<span>vscode|</span>');
  });

  it('keeps a changed preference in memory even when storage is unavailable', () => {
    setEditorPrefs({ editor: 'zed', customTemplate: 'x://{path}' });
    expect(renderToStaticMarkup(<Probe />)).toBe('<span>zed|x://{path}</span>');
  });

  it('attaches one window storage listener for all subscribers and removes it after the last', () => {
    const add = vi.fn();
    const remove = vi.fn();
    vi.stubGlobal('window', { addEventListener: add, removeEventListener: remove });
    try {
      const un1 = subscribePrefs(() => {});
      const un2 = subscribePrefs(() => {});
      expect(add).toHaveBeenCalledTimes(1);
      un1();
      expect(remove).not.toHaveBeenCalled();
      un2();
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0]![1]).toBe(add.mock.calls[0]![1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
