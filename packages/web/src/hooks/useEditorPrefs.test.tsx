import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_EDITOR_PREFS } from '@/lib/editor';
import { setEditorPrefs, useEditorPrefs } from './useEditorPrefs';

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
});
