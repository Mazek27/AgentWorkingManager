import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { CommitsPrsSection } from './CommitsPrsSection';

const pr = 'https://github.com/o/r/pull/12';
const base = {
  id: 't1',
  projectId: 'p1',
  files: ['src/a.ts'],
  commits: ['abcdef1234567'],
  prs: [pr],
  prSources: [],
  prStatuses: [],
};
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

  const meta = (o: object) => ({
    sha: 'abcdef1234567',
    subject: 'Fix the thing',
    author: 'Ann',
    authorLogin: null,
    committedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
    source: 'github',
    fetchedAt: '2026-01-01T00:00:00.000Z',
    error: null,
    ...o,
  });
  const withMeta = (m: object[]) => ({ ...base, prs: [], commitMeta: m }) as unknown as TaskDetail;

  it('shows subject, author and time when meta exists', () => {
    const html = renderStatic(<CommitsPrsSection task={withMeta([meta({})])} />);
    expect(html).toContain('data-tip="Fix the thing">Fix the thing</span>');
    // The author hides on phones (max-sm:hidden), the age stays.
    expect(html).toContain('<span class="max-sm:hidden">Ann · </span>3h');
  });

  it('stays sha-only without meta, subject or with an error-only row', () => {
    for (const m of [[], [meta({ subject: null, author: null, error: 'boom' })]]) {
      const html = renderStatic(<CommitsPrsSection task={withMeta(m)} />);
      expect(html).toContain('abcdef1<');
      expect(html).not.toContain('boom');
      expect(html).not.toContain('truncate');
    }
  });

  it('finds meta by prefix and prefers authorLogin', () => {
    const html = renderStatic(
      <CommitsPrsSection task={withMeta([meta({ sha: 'abcdef1', authorLogin: 'ann27', committedAt: null })])} />,
    );
    expect(html).toContain('Fix the thing');
    expect(html).toContain('>ann27<');
    expect(html).not.toContain('Ann');
  });
});
