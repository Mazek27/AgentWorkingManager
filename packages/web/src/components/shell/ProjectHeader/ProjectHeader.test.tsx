import type { Agent, Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ProjectHeader } from './ProjectHeader';

const project = { id: 'p1', name: 'AgentWorkingManager', rootPath: '/home/me/awm', repoUrl: null, githubRepo: 'Mazek27/awm' } as unknown as Project;
const agent = { id: 'a1', name: 'claude-code-1', lastSeenAt: new Date().toISOString() } as unknown as Agent;

describe('ProjectHeader (responsive, V18 mobile board)', () => {
  it('title shrinks to text-xl below md and keeps the desktop size', () => {
    const html = renderStatic(<ProjectHeader project={project} agents={[]} showActions={false} />);
    expect(html).toContain('max-md:text-xl');
    expect(html).toContain('text-2xl');
  });

  it('hides the subline below md', () => {
    const html = renderStatic(<ProjectHeader project={project} agents={[]} showActions={false} />);
    expect(html).toMatch(/<p class="truncate font-mono text-xs text-muted max-md:hidden"[^>]*>\/home\/me\/awm · github\.com\/Mazek27\/awm<\/p>/);
  });

  it('hides the agent presence below md but keeps the New task button', () => {
    const html = renderStatic(<ProjectHeader project={project} agents={[agent]} showActions onNewTask={() => {}} />);
    expect(html).toMatch(/<div class="[^"]*\bmax-md:hidden\b[^"]*" aria-label="Agents">/);
    expect(html).toContain('New task');
    expect(html).not.toMatch(/New task[^]*max-md:hidden/);
  });
});
