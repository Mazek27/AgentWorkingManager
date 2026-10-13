import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TaskKey } from './TaskKey';

describe('TaskKey', () => {
  it('renders the key as a mono chip', () => {
    const html = renderStatic(<TaskKey task={{ id: 'abcdefghijkl', key: 'AWM-12' }} />);
    expect(html).toContain('>AWM-12<');
    expect(html).toContain('font-mono');
    expect(html).not.toContain('<button');
  });

  it('falls back to the short id without a key', () => {
    expect(renderStatic(<TaskKey task={{ id: 'abcdefghijkl', key: null }} />)).toContain('>abcdefgh<');
    expect(renderStatic(<TaskKey task={{ id: 'abcdefghijkl' }} />)).toContain('>abcdefgh<');
  });

  it('with copy renders an always-visible labelled button with the tooltip', () => {
    const html = renderStatic(<TaskKey task={{ id: 'abcdefghijkl', key: 'AWM-12' }} copy />);
    expect(html).toContain('<button');
    expect(html).toContain('aria-label="Copy key AWM-12"');
    expect(html).toContain('data-tip="Copy key"');
  });
});
