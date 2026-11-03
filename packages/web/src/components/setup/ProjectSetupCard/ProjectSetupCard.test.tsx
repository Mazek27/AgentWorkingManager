import type { ProjectWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { ProjectSetupCard } from './ProjectSetupCard';

const base = {
  id: 'p1',
  name: 'Demo',
  repoUrl: null,
  githubRepo: null,
  definitionOfDone: [],
  taskCounts: { done: 0 },
} as unknown as ProjectWithCounts;

const seed = (project: ProjectWithCounts, complete: boolean) =>
  [
    [keys.labels(project.id), complete ? [{ id: 'l' }] : []],
    [keys.templates(project.id), complete ? [{ id: 't' }] : []],
    [keys.githubStatus(), { enabled: true, configured: complete, tokenSource: null, reason: null }],
    [keys.agentsForWithRemoved(project.id), complete ? [{ id: 'a' }] : []],
    [keys.notificationSettings(), { global: { kinds: complete ? { needsInput: { channels: ['inApp'] } } : {} } }],
  ] as const;

describe('ProjectSetupCard', () => {
  it('shows the checklist while steps remain', () => {
    const html = renderStatic(<ProjectSetupCard project={base} />, { data: seed(base, false) });
    expect(html).toContain('Project setup');
    expect(html).toContain('0 of 8 done');
    expect(html).toContain('href="/projects/p1/settings#dod"');
  });

  it('renders nothing once every step is done', () => {
    const done = {
      ...base,
      repoUrl: 'https://github.com/a/b',
      definitionOfDone: [{ id: 'x', text: 'y' }],
      taskCounts: { done: 1 },
    } as unknown as ProjectWithCounts;
    expect(renderStatic(<ProjectSetupCard project={done} />, { data: seed(done, true) })).toBe('');
  });

  it('renders nothing while the data loads', () => {
    expect(renderStatic(<ProjectSetupCard project={base} />)).toBe('');
  });
});
