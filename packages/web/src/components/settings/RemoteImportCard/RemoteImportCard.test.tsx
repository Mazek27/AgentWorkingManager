import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { RemoteImportCard, RemoteSource } from './RemoteImportCard';

describe('RemoteImportCard', () => {
  const html = renderStatic(<RemoteImportCard projectId="p1" />);

  it('is the #import-remote card with URL, password token, project and scope fields', () => {
    expect(html).toContain('id="import-remote"');
    expect(html).toContain('>Import from another AWM</h2>');
    expect(html).toContain('Board URL');
    expect(html).toContain('type="url"');
    expect(html).toContain('type="password"');
    expect(html).toContain('Remote project');
    expect(html).toContain('aria-label="Remote import scope"');
    expect(html).toContain('All tasks');
    expect(html).toContain('never stored');
  });

  it('has archived / documents on and the two migration options off', () => {
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="Include archived remote tasks"/);
    expect(html).toMatch(/aria-checked="true"[^>]*aria-label="Include remote task documents"/);
    expect(html).toMatch(/aria-checked="false"[^>]*aria-label="Keep original dates"/);
    expect(html).toMatch(/aria-checked="false"[^>]*aria-label="Assign by agent name"/);
  });

  it('disables Preview until URL and project are filled and Import until a preview', () => {
    expect(html).toMatch(/<button type="submit"[^>]*disabled[^>]*>Preview<\/button>/);
    expect(html).toMatch(/<button type="button"[^>]*disabled[^>]*>Import<\/button>/);
  });
});

describe('RemoteSource', () => {
  it('names the remote project and URL, with the export time when known', () => {
    const remote = {
      url: 'http://10.0.0.2:4000',
      project: { id: 'r1', name: 'Old board' },
      exportedAt: '2026-10-14T10:00:00.000Z',
    };
    const html = renderStatic(<RemoteSource remote={remote} now={Date.parse('2026-10-14T10:05:00.000Z')} />);
    expect(html).toContain('Old board');
    expect(html).toContain('http://10.0.0.2:4000');
    expect(html).toContain('exported');
    expect(html).toContain('dateTime="2026-10-14T10:00:00.000Z"');
    expect(renderStatic(<RemoteSource remote={{ ...remote, exportedAt: null }} now={0} />)).not.toContain('exported');
  });
});
