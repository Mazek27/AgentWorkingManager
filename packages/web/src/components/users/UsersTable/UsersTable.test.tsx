import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { UsersTable } from './UsersTable';

describe('UsersTable', () => {
  it('renders the uppercase header columns and its rows', () => {
    const html = renderStatic(
      <UsersTable>
        <li>row</li>
      </UsersTable>,
    );
    for (const h of ['Name', 'Projects', 'Role', 'Last seen']) expect(html).toContain(`>${h}<`);
    expect(html).toContain('uppercase');
    expect(html).toContain('aria-label="Users"');
    expect(html).toContain('<li>row</li>');
  });
});
