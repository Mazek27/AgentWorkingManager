import type { TaskDetail } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { CommitsPrsSection } from './CommitsPrsSection';

const pr = 'https://github.com/o/r/pull/12';
const base = { id: 't1', projectId: 'p1', files: ['src/a.ts'], commits: ['abcdef1234567'], prs: [pr], prSources: [], prStatuses: [] };
const task = base as unknown as TaskDetail;

describe('CommitsPrsSection', () => {
  it('has one "Commits / PRs" heading, commit chips before PR rows, both with unlink buttons and a collapsed Add', () => {
    const html = renderStatic(<CommitsPrsSection task={task} project={{ githubRepo: 'o/r' } as never} />);
    expect(html).toContain('>Commits / PRs</h2>');
    expect(html).not.toContain('src/a.ts');
    expect(html).toContain('href="https://github.com/o/r/commit/abcdef1234567"');
    expect(html.indexOf('abcdef1<')).toBeLessThan(html.indexOf('PR #12</a>'));
    expect(html).toMatch(/<button[^>]*aria-label="Unlink abcdef1234567"/);
    expect(html).toMatch(/<button[^>]*aria-label="Unlink https:\/\/github.com\/o\/r\/pull\/12"/);
    expect(html).toContain('>Add</button>');
    expect(html).not.toContain('<textarea');
  });

  it('says so when nothing is linked', () => {
    const html = renderStatic(<CommitsPrsSection task={{ ...base, commits: [], prs: [] } as unknown as TaskDetail} />);
    expect(html).toContain('No linked commits or pull requests.');
  });
});
