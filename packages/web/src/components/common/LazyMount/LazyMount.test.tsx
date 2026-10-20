import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LazyMount } from './LazyMount';

afterEach(() => vi.unstubAllGlobals());

describe('LazyMount', () => {
  it('renders the children without an IntersectionObserver', () => {
    expect(renderToStaticMarkup(<LazyMount id="x">hello</LazyMount>)).toBe('hello');
  });

  it('renders an anchor placeholder until seen when observers exist', () => {
    vi.stubGlobal('IntersectionObserver', class {});
    const html = renderToStaticMarkup(<LazyMount id="labels">hello</LazyMount>);
    expect(html).toContain('id="labels"');
    expect(html).not.toContain('hello');
  });

  it('mounts at once when forced', () => {
    vi.stubGlobal('IntersectionObserver', class {});
    expect(
      renderToStaticMarkup(
        <LazyMount id="labels" force>
          hello
        </LazyMount>,
      ),
    ).toBe('hello');
  });
});
