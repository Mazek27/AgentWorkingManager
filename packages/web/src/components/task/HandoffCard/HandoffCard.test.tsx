import { describe, expect, it } from 'vitest';
import type { TaskSummary } from '@awm/shared';
import { renderStatic } from '@/test/renderStatic';
import { HandoffCard } from './HandoffCard';

const summary: TaskSummary = {
  changed: 'Did it.',
  files: ['src/a.ts', 'docs/b.md'],
  remaining: '',
  agentName: 'worker',
  createdAt: '2026-10-08T10:00:00.000Z',
} as TaskSummary;

describe('HandoffCard', () => {
  it('links the files to the chosen editor (same tab) when the project root is known', () => {
    const html = renderStatic(<HandoffCard summary={summary} project={{ rootPath: '/home/me/r' }} />);
    expect(html).toContain('href="vscode://file/home/me/r/src/a.ts"');
    expect(html).toContain('href="vscode://file/home/me/r/docs/b.md"');
    expect(/<a[^>]*href="vscode:[^>]*>/.exec(html)?.[0]).not.toContain('target=');
  });

  it('lists the files as plain text without a project', () => {
    const html = renderStatic(<HandoffCard summary={summary} />);
    expect(html).not.toContain('<a ');
    expect(html).toContain('>src/a.ts</span>');
  });
});
