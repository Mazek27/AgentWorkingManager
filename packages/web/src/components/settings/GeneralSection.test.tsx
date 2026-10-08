import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Project } from '@awm/shared';
import { GeneralSection } from '@/components/settings/GeneralSection';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: 'C:\\code\\AgentWorkingManager',
  repoUrl: 'https://github.com/owner/AgentWorkingManager',
  githubRepo: null,
  description: 'Local task board for Claude Code agents.',
  definitionOfDone: [],
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const render = (p: Project) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <GeneralSection project={p} />
    </QueryClientProvider>,
  );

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
      expect(html).toContain(`<label for="${id}"`);
      expect(html).toContain(`>${label}</label>`);
    }
    expect(html).toContain('value="AgentWorkingManager"');
    expect(html).toContain('value="C:\\code\\AgentWorkingManager"');
    expect(html).toContain('value="https://github.com/owner/AgentWorkingManager"');
    expect(html).toContain('Local task board for Claude Code agents.</textarea>');
    expect(html).toContain('Used to link files and commits on tasks.');
    const repo = /<input[^>]*id="g-repo"[^>]*>/.exec(html)?.[0];
    expect(repo).toContain('font-mono');
    expect(repo).toContain('type="url"');
  });

  it('shows null fields as empty inputs', () => {
    const html = render({ ...project, rootPath: null, repoUrl: null, description: null });
    const root = /<input[^>]*id="g-root"[^>]*>/.exec(html)?.[0];
    expect(root).toContain('value=""');
    expect(html).toContain('></textarea>');
  });
});
