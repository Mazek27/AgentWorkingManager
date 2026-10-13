import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { setEditorPrefs } from '@/hooks/useEditorPrefs';
import { DEFAULT_EDITOR_PREFS } from '@/lib/links/editor';
import { renderStatic } from '@/test/renderStatic';
import { LinkList } from './LinkList';

const project = { rootPath: '/home/me/r', repoUrl: 'https://github.com/o/r' };
const links = { files: ['src/a.ts'], commits: ['abcdef1234567'] };

afterEach(() => setEditorPrefs(DEFAULT_EDITOR_PREFS));

describe('LinkList', () => {
  it('lists files first, then commits as short SHAs; files open in VS Code by default, commits on the repo', () => {
    const html = renderToStaticMarkup(<LinkList {...links} project={project} />);
    expect(html).toContain('font-mono text-xs');
    expect(html.indexOf('src/a.ts')).toBeLessThan(html.indexOf('abcdef1<'));
    expect(html).toContain('href="vscode://file/home/me/r/src/a.ts"');
    expect(html).toContain('href="https://github.com/o/r/commit/abcdef1234567"');
    expect(html).toContain('data-tip="abcdef1234567"');
    expect(html).toContain('>file<');
    expect(html).toContain('>commit<');
    expect(html).not.toContain('Unlink');
    expect(html).not.toContain('Add links');
  });

  it('opens editor links in the same tab and repository links in a new one', () => {
    const editor = renderToStaticMarkup(<LinkList {...links} project={project} />);
    expect(/<a[^>]*href="vscode:[^>]*>/.exec(editor)?.[0]).not.toContain('target=');
    expect(/<a[^>]*href="https:\/\/github.com\/o\/r\/commit[^>]*>/.exec(editor)?.[0]).toContain('target="_blank" rel="noreferrer noopener"');
    setEditorPrefs({ editor: 'repo', customTemplate: '' });
    const repo = renderToStaticMarkup(<LinkList {...links} project={project} />);
    expect(/<a[^>]*href="https:\/\/github.com\/o\/r\/blob\/HEAD\/src\/a.ts"[^>]*>/.exec(repo)?.[0]).toContain('target="_blank"');
  });

  it('follows the editor chosen in the settings', () => {
    setEditorPrefs({ editor: 'pycharm', customTemplate: '' });
    expect(renderToStaticMarkup(<LinkList {...links} project={project} />)).toContain(
      'href="jetbrains://pycharm/navigate/reference?project=r&amp;path=src/a.ts"',
    );
    setEditorPrefs({ editor: 'custom', customTemplate: 'myed://{relPath}' });
    expect(renderToStaticMarkup(<LinkList {...links} project={project} />)).toContain('href="myed://src/a.ts"');
    setEditorPrefs({ editor: 'none', customTemplate: '' });
    const none = renderToStaticMarkup(<LinkList {...links} project={project} />);
    expect(none).not.toContain('vscode:');
    expect(none).not.toContain('myed:');
    expect(none).toContain('Editor links are off');
    expect(none).toContain('href="https://github.com/o/r/commit/abcdef1234567"');
  });

  it('renders plain text with the reason as tooltip when there is no link target', () => {
    const html = renderStatic(<LinkList files={['src/a.ts']} commits={['abcdef1234567']} project={undefined} />);
    expect(html).not.toContain('<a ');
    expect(html).toContain('<span class="min-w-0 break-all" data-state="closed" data-tip="src/a.ts\nSet the project root path in Settings → General to open files in VS Code.">src/a.ts</span>');
    expect(html).toContain('abcdef1234567\nSet the Repository URL in Settings → General to link commits.');
  });

  it('links commits of a GitLab project and of a project with only a GitHub repo', () => {
    expect(renderToStaticMarkup(<LinkList files={[]} commits={['abcdef1']} project={{ rootPath: null, repoUrl: 'https://gitlab.com/g/p' }} />)).toContain(
      'href="https://gitlab.com/g/p/-/commit/abcdef1"',
    );
    expect(renderToStaticMarkup(<LinkList files={[]} commits={['abcdef1']} project={{ githubRepo: 'o/r' }} />)).toContain(
      'href="https://github.com/o/r/commit/abcdef1"',
    );
  });

  it('adds unlink buttons and the Add links button when editable', () => {
    const html = renderToStaticMarkup(
      <LinkList {...links} project={project} removing onRemove={() => {}} onAdd={() => Promise.resolve()} />,
    );
    expect(html).toMatch(/<button[^>]*aria-label="Unlink src\/a.ts"[^>]*disabled=""/);
    expect(html).toContain('data-tip="Unlink"');
    expect(html).toContain('>Add links</button>');
  });

  it('shows only one kind, without the kind column, with that kind in the empty text and add button', () => {
    const files = renderToStaticMarkup(<LinkList {...links} kind="files" project={project} onAdd={() => Promise.resolve()} />);
    expect(files).toContain('src/a.ts');
    expect(files).not.toContain('abcdef1');
    expect(files).not.toContain('>file<');
    expect(files).toContain('>Add files</button>');
    const commits = renderToStaticMarkup(<LinkList {...links} kind="commits" project={project} onAdd={() => Promise.resolve()} />);
    expect(commits).toContain('abcdef1<');
    expect(commits).not.toContain('src/a.ts');
    expect(commits).not.toContain('>commit<');
    expect(commits).toContain('>Add commits</button>');
    expect(renderToStaticMarkup(<LinkList files={[]} commits={['abcdef1']} kind="files" project={project} />)).toContain('No linked files.');
    expect(renderToStaticMarkup(<LinkList files={['a']} commits={[]} kind="commits" project={project} />)).toContain('No linked commits.');
  });

  it('says so when nothing is linked', () => {
    expect(renderToStaticMarkup(<LinkList files={[]} commits={[]} project={project} />)).toContain('No linked files or commits.');
  });

  it('shows linked pull requests as chips above the rows, opening in a new tab with the URL as tooltip', () => {
    const pr = 'https://github.com/o/r/pull/12';
    const html = renderStatic(<LinkList {...links} prs={[pr]} project={project} />);
    expect(html).toContain('<h3 id="links-prs-heading" class="text-xs font-medium text-muted">Pull requests</h3>');
    expect(html).toContain('aria-labelledby="links-prs-heading"');
    expect(renderStatic(<LinkList {...links} prs={[pr]} project={project} idPrefix="task-links" />)).toContain('id="task-links-prs-heading"');
    expect(html).toMatch(/<a href="https:\/\/github.com\/o\/r\/pull\/12" target="_blank" rel="noreferrer"[^>]*>/);
    expect(html).toContain(`data-tip="${pr}"`);
    expect(html).toContain('PR #12</a>');
    expect(html.indexOf('PR #12')).toBeLessThan(html.indexOf('src/a.ts'));
    // With `kind="commits"` (the task's Commits section): the chips sit above the commit rows; no commit is no commit.
    const commits = renderStatic(<LinkList {...links} kind="commits" prs={[pr]} project={project} idPrefix="task-commits" />);
    expect(commits).toContain('id="task-commits-prs-heading"');
    expect(commits.indexOf('PR #12')).toBeLessThan(commits.indexOf('abcdef1<'));
    const onlyPrs = renderStatic(<LinkList files={[]} commits={[]} kind="commits" prs={[pr]} project={project} />);
    expect(onlyPrs).toContain('PR #12');
    expect(onlyPrs).toContain('No linked commits.');
    expect(renderStatic(<LinkList {...links} project={project} />)).not.toContain('Pull requests');
  });

  it('adds an unlink button per PR chip (disabled while removing) only with onRemovePr', () => {
    const pr = 'https://github.com/o/r/pull/12';
    const html = renderStatic(<LinkList {...links} kind="commits" prs={[pr]} project={project} removing onRemovePr={() => {}} />);
    expect(html).toMatch(/<button[^>]*aria-label="Unlink https:\/\/github.com\/o\/r\/pull\/12"[^>]*disabled=""/);
    expect(renderStatic(<LinkList {...links} kind="commits" prs={[pr]} project={project} />)).not.toContain(`Unlink ${pr}`);
  });

  it('shows a status chip per PR with a row and the Refresh button only with onRefreshPrs', () => {
    const pr = 'https://github.com/o/r/pull/12';
    const other = 'https://github.com/o/r/pull/13';
    const row = {
      url: pr,
      repo: 'o/r',
      number: 12,
      title: null,
      state: 'merged' as const,
      checks: 'none' as const,
      mergedAt: null,
      fetchedAt: new Date().toISOString(),
      checkedAt: new Date().toISOString(),
      error: null,
    };
    const html = renderStatic(
      <LinkList {...links} kind="commits" prs={[pr, other]} prStatuses={[row]} project={project} onRefreshPrs={() => {}} />,
    );
    expect(html).toContain('aria-label="PR #12 merged"');
    expect(html).not.toContain('PR #13 ');
    expect(html).toMatch(/<button[^>]*aria-label="Refresh pull request status"/);
    const refreshing = renderStatic(<LinkList {...links} kind="commits" prs={[pr]} project={project} onRefreshPrs={() => {}} refreshingPrs />);
    expect(refreshing).toMatch(/<button[^>]*aria-label="Refreshing pull request status"[^>]*disabled=""/);
    const plain = renderStatic(<LinkList {...links} kind="commits" prs={[pr]} project={project} />);
    expect(plain).not.toContain('Refresh pull request status');
    expect(plain).not.toContain('PR #12 merged');
  });
});
