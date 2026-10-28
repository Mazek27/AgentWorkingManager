import type { Project } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { GeneralSection } from './GeneralSection';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: 'C:\\code\\AgentWorkingManager',
  rootPaths: [],
  repoUrl: 'https://github.com/owner/AgentWorkingManager',
  githubRepo: null,
  description: 'Local task board for Claude Code agents.',
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  definitionOfDone: [],
  wipLimit: 0,
  reviewRequired: false,
  requireCriteria: false,
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  visibility: 'open',
  prMergeAction: 'none',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const render = (p: Project) => renderStatic(<GeneralSection project={p} />);

describe('GeneralSection', () => {
  it('is the #general section with a Save button that is disabled while the form matches the project', () => {
    const html = render(project);
    expect(html).toContain('id="general"');
    expect(html).toContain('aria-labelledby="h-general"');
    const save = /<button[^>]*type="submit"[^>]*>Save changes<\/button>/.exec(html)?.[0];
    expect(save).toBeDefined();
    expect(save).toContain('disabled=""');
    expect(html).not.toContain('>Discard<');
  });

  it('labels and prefills every field; the repository URL carries its hint and is monospaced', () => {
    const html = render(project);
    for (const [id, label] of [
      ['g-name', 'Name'],
      ['g-root', 'Root path'],
      ['g-repo', 'Repository URL'],
      ['g-desc', 'Description (Markdown)'],
    ]) {
      expect(html).toMatch(new RegExp(`<label[^>]*for="${id}"[^>]*>${label.replace(/[()]/g, '\\$&')}</label>`));
    }
    expect(html).toContain('value="AgentWorkingManager"');
    expect(html).toContain('value="C:\\code\\AgentWorkingManager"');
    expect(html).toContain('value="https://github.com/owner/AgentWorkingManager"');
    expect(html).toContain('Local task board for Claude Code agents.</textarea>');
    expect(html).toContain('Used to link commits on tasks (and files, with the Repository editor).');
    const repo = /<input[^>]*id="g-repo"[^>]*>/.exec(html)?.[0];
    expect(repo).toContain('font-mono');
    expect(repo).toContain('type="url"');
  });

  it('has a numeric "WIP limit per agent" field (0..100, 0 = off) prefilled from the project', () => {
    const html = render({ ...project, wipLimit: 3 });
    expect(html).toMatch(/<label[^>]*for="g-wip"[^>]*>WIP limit per agent<\/label>/);
    const wip = /<input[^>]*id="g-wip"[^>]*>/.exec(html)?.[0];
    expect(wip).toContain('type="number"');
    expect(wip).toContain('min="0"');
    expect(wip).toContain('max="100"');
    expect(wip).toContain('value="3"');
    expect(wip).not.toContain('aria-invalid');
    expect(html).toContain('0 = off.');
  });

  it('flags an out-of-range WIP limit under the field and keeps Save disabled', () => {
    const html = render({ ...project, wipLimit: 150 });
    const wip = /<input[^>]*id="g-wip"[^>]*>/.exec(html)?.[0];
    expect(wip).toContain('value="150"');
    expect(wip).toContain('aria-invalid="true"');
    expect(html).toContain('Enter a whole number from 0 to 100 (0 = off).');
    expect(/<button[^>]*type="submit"[^>]*>Save changes<\/button>/.exec(html)?.[0]).toContain('disabled=""');
  });

  it('ends with the project key form, as a block inside the General card (not a card of its own)', () => {
    const html = render({ ...project, key: 'AWM' });
    const general = html.slice(html.indexOf('id="general"'));
    const keyAt = general.indexOf('id="project-key"');
    expect(keyAt).toBeGreaterThan(general.indexOf('Save changes'));
    expect(html.match(/<section /g)?.length).toBe(1);
    expect(html).toContain('>Project key</h3>');
    expect(html).toContain('id="project-budget"');
    expect(html.match(/<form /g)?.length).toBe(3);
    expect(html).toContain('value="AWM"');
  });

  it('shows null fields as empty inputs', () => {
    const html = render({ ...project, rootPath: null, repoUrl: null, description: null });
    const root = /<input[^>]*id="g-root"[^>]*>/.exec(html)?.[0];
    expect(root).toContain('value=""');
    expect(html).toContain('></textarea>');
  });
});
