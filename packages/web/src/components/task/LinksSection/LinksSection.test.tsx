import type { TaskDetail } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { LinksSection } from './LinksSection';

const pr = 'https://github.com/o/r/pull/12';
const task = { id: 't1', projectId: 'p1', files: ['src/a.ts'], commits: ['abcdef1234567'], prs: [pr] } as unknown as TaskDetail;

describe('LinksSection', () => {
  it('puts an unlink button on each PR chip in the Commits section', () => {
    const html = renderStatic(<LinksSection task={task} kind="commits" />);
    expect(html).toContain('PR #12</a>');
    expect(html).toMatch(/<button[^>]*aria-label="Unlink https:\/\/github.com\/o\/r\/pull\/12"/);
    expect(html).toMatch(/<button[^>]*aria-label="Unlink abcdef1234567"/);
    expect(html).toContain('>Add commits</button>');
  });

  it('shows no PRs in the Files section', () => {
    const html = renderStatic(<LinksSection task={task} kind="files" />);
    expect(html).not.toContain('PR #12');
    expect(html).not.toContain('Pull requests');
    expect(html).toMatch(/<button[^>]*aria-label="Unlink src\/a.ts"/);
  });
});
