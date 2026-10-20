import type { InvitePreview } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { InvitePage } from './InvitePage';

describe('InvitePage', () => {
  it('renders the accept form from the preview of the URL token', () => {
    const data: InvitePreview = {
      status: 'pending',
      role: 'viewer',
      invitedBy: null,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      projects: [],
      email: null,
    };
    const html = renderStatic(<InvitePage />, {
      route: '/invite/abc',
      path: '/invite/:token',
      data: [[keys.invitePreview('abc'), data]],
    });
    expect(html).toContain('aria-label="Accept invite"');
    expect(html).toContain('Viewer');
    expect(html).toContain('You were invited to the board as a viewer.');
  });
});
