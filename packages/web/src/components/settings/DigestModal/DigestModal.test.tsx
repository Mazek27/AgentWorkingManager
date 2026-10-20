import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { digestSearch, EMPTY_DIGEST_PARAMS } from '@/lib/activity/digest';
import { renderStatic } from '@/test/renderStatic';
import { DigestBody } from './DigestBody';

describe('DigestBody', () => {
  it('has the range inputs, a loading preview and disabled Copy / Download until the digest arrived', () => {
    const html = renderStatic(<DigestBody projectId="p1" projectName="AWM" />);
    expect(html).toContain('id="digest-since"');
    expect(html).toContain('id="digest-until"');
    expect(html).toContain('Loading...');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Copy<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Download \.md<\/button>/);
  });

  it('renders the fetched Markdown and enables Copy / Download', () => {
    const html = renderStatic(<DigestBody projectId="p1" projectName="AWM" />, {
      data: [[keys.digestFor('p1', digestSearch(EMPTY_DIGEST_PARAMS)), '# AWM digest\n\n## Closed (1)\n- **Ship it**']],
    });
    expect(html).toContain('Closed (1)');
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Copy<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Download \.md<\/button>/);
  });
});
