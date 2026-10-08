import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LinkList } from './LinkList';

const project = { rootPath: null, repoUrl: 'https://github.com/o/r' };
const links = { files: ['src/a.ts'], commits: ['abcdef1234567'] };

describe('LinkList', () => {
  it('lists files first, then commits as short SHAs, with the full value as tooltip', () => {
    const html = renderToStaticMarkup(<LinkList {...links} project={project} />);
    expect(html).toContain('font-mono text-xs');
    expect(html.indexOf('src/a.ts')).toBeLessThan(html.indexOf('abcdef1<'));
    expect(html).toContain('href="https://github.com/o/r/blob/HEAD/src/a.ts"');
    expect(html).toContain('href="https://github.com/o/r/commit/abcdef1234567"');
    expect(html).toContain('data-tip="abcdef1234567"');
    expect(html).toContain('>file<');
    expect(html).toContain('>commit<');
    expect(html).not.toContain('Unlink');
    expect(html).not.toContain('Add links');
  });

  it('renders plain text without a link target', () => {
    const html = renderToStaticMarkup(<LinkList files={['src/a.ts']} commits={[]} project={undefined} />);
    expect(html).toContain('<span class="min-w-0 break-all" data-state="closed" data-tip="src/a.ts">src/a.ts</span>');
  });

  it('adds unlink buttons and the Add links button when editable', () => {
    const html = renderToStaticMarkup(
      <LinkList {...links} project={project} removing onRemove={() => {}} onAdd={() => Promise.resolve()} />,
    );
    expect(html).toMatch(/<button[^>]*aria-label="Unlink src\/a.ts"[^>]*disabled=""/);
    expect(html).toContain('data-tip="Unlink"');
    expect(html).toContain('>Add links</button>');
  });

  it('says so when nothing is linked', () => {
    expect(renderToStaticMarkup(<LinkList files={[]} commits={[]} project={project} />)).toContain('No linked files or commits.');
  });
});
