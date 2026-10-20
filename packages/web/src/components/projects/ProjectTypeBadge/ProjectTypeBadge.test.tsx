import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ProjectTypeBadge, projectType } from './ProjectTypeBadge';

describe('projectType', () => {
  it('derives github, git and local', () => {
    expect(projectType({ githubRepo: 'o/r', repoUrl: 'https://github.com/o/r' })).toBe('github');
    expect(projectType({ githubRepo: null, repoUrl: 'git@host:o/r.git' })).toBe('git');
    expect(projectType({ githubRepo: null, repoUrl: null })).toBe('local');
    expect(projectType({})).toBe('local');
  });
});

describe('ProjectTypeBadge', () => {
  it('github glyph: accent, labelled, tip is the repo', () => {
    const html = renderStatic(<ProjectTypeBadge project={{ githubRepo: 'o/r' }} />);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="GitHub project"');
    expect(html).toContain('text-accent');
    expect(html).toContain('data-tip="o/r"');
    expect(html).toContain('size-3');
  });

  it('git glyph: muted, tip is the repo url', () => {
    const html = renderStatic(<ProjectTypeBadge project={{ repoUrl: 'git@host:o/r.git' }} />);
    expect(html).toContain('aria-label="Git project"');
    expect(html).toContain('text-muted');
    expect(html).not.toContain('text-accent');
    expect(html).toContain('data-tip="git@host:o/r.git"');
  });

  it('local glyph: muted, tip is the path or a fallback', () => {
    const withPath = renderStatic(<ProjectTypeBadge project={{ rootPath: '/home/x/proj' }} />);
    expect(withPath).toContain('aria-label="Local project"');
    expect(withPath).toContain('text-muted');
    expect(withPath).toContain('data-tip="/home/x/proj"');
    expect(renderStatic(<ProjectTypeBadge project={{}} />)).toContain('data-tip="Local project, no remote"');
  });

  it('chip: text and glyph per type', () => {
    for (const [project, text] of [
      [{ githubRepo: 'o/r' }, '>github<'],
      [{ repoUrl: 'https://x/y.git' }, '>git<'],
      [{}, '>local<'],
    ] as const) {
      const html = renderStatic(<ProjectTypeBadge project={project} chip />);
      expect(html).toContain(text);
      expect(html).toContain('<svg');
    }
  });
});
