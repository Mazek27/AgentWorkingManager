import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BrowserStateChip } from './BrowserStateChip';

const html = (support: Parameters<typeof BrowserStateChip>[0]['support'], enabled: boolean) =>
  renderToStaticMarkup(<BrowserStateChip support={support} enabled={enabled} />);

describe('BrowserStateChip', () => {
  it('granted and enabled: green State chip', () => {
    const out = html('granted', true);
    expect(out).toContain('>enabled<');
    expect(out).toContain('font-semibold');
  });

  it('granted but off, or not asked yet: neutral "off"', () => {
    expect(html('granted', false)).toContain('>off<');
    expect(html('default', true)).toContain('>off<');
    expect(html('default', false)).not.toContain('enabled');
  });

  it('denied: red Alert chip with an icon', () => {
    const out = html('denied', true);
    expect(out).toContain('blocked by browser');
    expect(out).toContain('<svg');
  });

  it('unsupported and insecure: "not supported"', () => {
    expect(html('unsupported', false)).toContain('not supported');
    expect(html('insecure', true)).toContain('not supported');
  });
});
