import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { NewInviteDialog } from './NewInviteDialog';

const props = { isAdmin: true, projects: [{ id: 'p1', name: 'Alpha' }], onOpenChange: () => {}, onCreated: () => {} };

describe('NewInviteDialog', () => {
  it('renders nothing while closed', () => {
    expect(renderStatic(<NewInviteDialog {...props} open={false} />)).toBe('');
  });

  it('renders nothing statically when open (content is a Radix portal)', () => {
    expect(renderStatic(<NewInviteDialog {...props} open />)).not.toContain('Create invite');
  });
});
