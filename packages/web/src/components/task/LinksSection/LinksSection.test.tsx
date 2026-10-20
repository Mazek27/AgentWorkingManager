import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { LinksSection } from './LinksSection';

const task = {
  id: 't1',
  projectId: 'p1',
  files: ['src/a.ts'],
  commits: ['abcdef1234567'],
  prs: [],
} as unknown as TaskDetail;

describe('LinksSection', () => {
  it('lists only the files, headed "Files" without a count, with unlink buttons and a collapsed Add', () => {
    const html = renderStatic(<LinksSection task={task} />);
    expect(html).toContain('>Files</h2>');
    expect(html).not.toContain('1 file');
    expect(html).toContain('src/a.ts');
    expect(html).not.toContain('abcdef1');
    expect(html).toMatch(/<button[^>]*aria-label="Unlink src\/a.ts"/);
    expect(html).toContain('>Add</button>');
    expect(html).not.toContain('<textarea');
  });
});
