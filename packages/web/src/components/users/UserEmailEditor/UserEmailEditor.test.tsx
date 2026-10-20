import type { User } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { UserEmailEditor } from './UserEmailEditor';

const user: User = {
  id: 'u2',
  name: 'Ola',
  role: 'member',
  isBootstrap: false,
  createdAt: '2026-10-01T00:00:00.000Z',
  lastSeenAt: null,
  deactivatedAt: null,
  email: 'ola@example.com',
};

describe('UserEmailEditor', () => {
  it('renders the address in a labelled form with Save disabled until it changes', () => {
    const html = renderStatic(<UserEmailEditor user={user} />);
    expect(html).toContain('aria-label="Email of Ola"');
    expect(html).toContain('value="ola@example.com"');
    expect(html).toContain('Save email');
    expect(html).toContain('disabled');
  });
});
