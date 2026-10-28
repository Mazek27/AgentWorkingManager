import type { Project } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { setEditorPrefs } from '@/hooks/useEditorPrefs';
import { DEFAULT_EDITOR_PREFS, EDITOR_PRESETS } from '@/lib/links/editor';
import { renderStatic } from '@/test/renderStatic';
import { EditorSection } from './EditorSection';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: 'C:\\code\\AgentWorkingManager',
  rootPaths: [],
  repoUrl: 'https://github.com/owner/AgentWorkingManager',
  githubRepo: null,
  description: null,
  definitionOfDone: [],
  reviewRequired: false,
  requireCriteria: false,
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  visibility: 'open',
  prMergeAction: 'none',
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  wipLimit: 0,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const render = (p: Project = project) => renderStatic(<EditorSection project={p} />);

afterEach(() => setEditorPrefs(DEFAULT_EDITOR_PREFS));

describe('EditorSection', () => {
  it('is the #editor section; says the choice is per browser and applies to all projects', () => {
    const html = render();
    expect(html).toContain('id="editor"');
    expect(html).toContain('aria-labelledby="h-editor"');
    expect(html).toContain('>Editor</h2>');
    expect(html).toContain('Saved in this browser; applies to all projects.');
  });

  it('shows a labelled select with the chosen preset and its hint (VS Code by default)', () => {
    const html = render();
    expect(html).toMatch(/<label[^>]*for="ed-editor"[^>]*>Open files in<\/label>/);
    const trigger =
      /<button[^>]*id="ed-editor"[^>]*role="combobox"[^>]*>|<button[^>]*role="combobox"[^>]*id="ed-editor"[^>]*>/.exec(
        html,
      )?.[0];
    expect(trigger).toBeDefined();
    expect(html).toContain('VS Code');
    expect(html).toContain('vscode:// URL handler');
    expect(html).not.toContain('id="ed-template"');
    // every preset is offered (the select sizes itself from all labels)
    for (const p of EDITOR_PRESETS) expect(html).toContain(p.label);
  });

  it('previews the link README.md gets in this project', () => {
    expect(render()).toContain('vscode://file/C:/code/AgentWorkingManager/README.md');
    setEditorPrefs({ editor: 'webstorm', customTemplate: '' });
    const jb = render();
    expect(jb).toContain('jetbrains://web-storm/navigate/reference?project=AgentWorkingManager&amp;path=README.md');
    expect(jb).toContain('JetBrains Toolbox app');
    setEditorPrefs({ editor: 'repo', customTemplate: '' });
    expect(render()).toContain('https://github.com/owner/AgentWorkingManager/blob/HEAD/README.md');
  });

  it('previews plain text with the reason when there is no link', () => {
    expect(render({ ...project, rootPath: null })).toContain(
      'plain text: Set the project root path in Settings → General to open files in VS Code.',
    );
    setEditorPrefs({ editor: 'none', customTemplate: '' });
    expect(render()).toContain('plain text: Editor links are off');
    setEditorPrefs({ editor: 'repo', customTemplate: '' });
    expect(render({ ...project, repoUrl: null })).toContain('plain text: Set the Repository URL');
  });

  it('shows the template input with the placeholder list only for the custom preset', () => {
    setEditorPrefs({ editor: 'custom', customTemplate: 'myed://open?f={relPath}' });
    const html = render();
    expect(html).toMatch(/<label[^>]*for="ed-template"[^>]*>URL template<\/label>/);
    expect(/<input[^>]*id="ed-template"[^>]*>/.exec(html)?.[0]).toContain('value="myed://open?f={relPath}"');
    for (const name of ['{path}', '{relPath}', '{project}', '{repo}']) expect(html).toContain(name);
    expect(html).toContain('myed://open?f=README.md');
    setEditorPrefs({ editor: 'custom', customTemplate: '' });
    expect(render()).toContain('plain text: Enter a URL template');
  });
});
