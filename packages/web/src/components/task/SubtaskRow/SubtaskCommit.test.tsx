import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SubtaskCommit } from './SubtaskCommit';

describe('SubtaskCommit', () => {
  it('links the latest commit to the repository host', () => {
    const html = renderStatic(<SubtaskCommit commits={['aaaaaaa1', 'bbbbbbb2']} project={{ repoUrl: 'https://gitlab.com/g/p' }} />);
    expect(html).toContain('href="https://gitlab.com/g/p/-/commit/bbbbbbb2"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('data-tip="2 commits (latest bbbbbbb2)"');
    expect(html).toContain('>bbbbbbb</a>');
  });

  it('falls back to the GitHub repo of the project', () => {
    expect(renderStatic(<SubtaskCommit commits={['abcdef1']} project={{ githubRepo: 'o/r' }} />)).toContain('href="https://github.com/o/r/commit/abcdef1"');
  });

  it('shows plain text and says how to get a link without a repository', () => {
    const html = renderStatic(<SubtaskCommit commits={['abcdef1234']} project={{ rootPath: '/r' }} />);
    expect(html).not.toContain('<a ');
    expect(html).toContain('>abcdef1</span>');
    expect(html).toContain('Set the Repository URL in Settings → General to link commits.');
  });

  it('renders nothing without commits', () => {
    expect(renderStatic(<SubtaskCommit commits={[]} project={undefined} />)).toBe('');
  });
});
