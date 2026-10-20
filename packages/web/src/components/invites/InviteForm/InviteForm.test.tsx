import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { InviteForm } from './InviteForm';

const projects = [{ id: 'p1', name: 'Alpha' }];

describe('InviteForm', () => {
  it('admin: role select, project checkboxes, no e-mail without a mailer', () => {
    const html = renderStatic(<InviteForm isAdmin projects={projects} onCreated={() => {}} />);
    expect(html).toContain('aria-label="Invite role"');
    expect(html).toContain('aria-label="Project Alpha"');
    expect(html).not.toContain('Invite e-mail');
    expect(html).toContain('Create invite');
  });

  it('shows the e-mail field when the board can send mail', () => {
    expect(renderStatic(<InviteForm isAdmin projects={[]} showEmail onCreated={() => {}} />)).toContain(
      'aria-label="Invite e-mail"',
    );
  });

  it('owner without a project cannot create', () => {
    const html = renderStatic(<InviteForm isAdmin={false} projects={[]} onCreated={() => {}} />);
    expect(html).toContain('You own no project yet');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Create invite/);
  });
});
