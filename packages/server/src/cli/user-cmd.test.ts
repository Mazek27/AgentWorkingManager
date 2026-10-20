import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseProjectRole,
  parseRole,
  parseVisibility,
  runServicesCommand,
  runUserCommand,
  userAccess,
  userAdd,
  userGrant,
  userInvite,
  userLink,
  userList,
  userRevoke,
  userSetActive,
  userSetEmail,
} from './user-cmd.js';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const dbFile = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'awm-user-'));
  dirs.push(dir);
  return path.join(dir, 'awm.db');
};

describe('awm user', () => {
  it('add / list / link / deactivate / activate on the database file', () => {
    const db = dbFile();
    const added = runUserCommand(db, (u) => userAdd(u, 'Ola', 'viewer', 'http://localhost:4000/'));
    expect(added.exitCode).toBe(0);
    expect(added.lines[0]).toBe('added Ola (viewer)');
    const token = added.lines[1]!.replace('token: ', '');
    expect(added.lines[2]).toBe(`login link: http://localhost:4000/#token=${encodeURIComponent(token)}`);

    expect(runUserCommand(db, (u) => userAdd(u, 'ola', 'member', 'x')).exitCode).toBe(1);
    expect(runUserCommand(db, (u) => userAdd(u, '  ', 'member', 'x')).exitCode).toBe(2);

    const linked = runUserCommand(db, (u) => userLink(u, 'OLA', 'http://h:1'));
    expect(linked.lines[0]).toBe('new login link for Ola');
    expect(linked.lines[1]).not.toBe(added.lines[1]);

    expect(runUserCommand(db, (u) => userSetActive(u, 'ola', false)).lines).toEqual(['Ola is deactivated']);
    expect(runUserCommand(db, (u) => userList(u)).lines).toEqual(['Ola\tviewer\tdeactivated']);
    expect(runUserCommand(db, (u) => userSetActive(u, 'ola', true)).lines).toEqual(['Ola is active']);
    const missing = runUserCommand(db, (u) => userLink(u, 'nobody', 'x'));
    expect(missing).toEqual({ lines: ['User not found: nobody'], exitCode: 1 });
  });

  it('parseRole', () => {
    expect(parseRole('Admin')).toBe('admin');
    expect(() => parseRole('owner')).toThrow(/admin, member, viewer/);
  });

  it('list without users', () => {
    expect(runUserCommand(dbFile(), (u) => userList(u)).lines).toEqual(['no users yet (`awm user add <name>`)']);
  });
});

describe('awm user grant / revoke / access', () => {
  it('grants, changes a role, revokes and prints access', () => {
    const db = dbFile();
    runUserCommand(db, (u) => userAdd(u, 'Ola', 'member', 'x'));
    runUserCommand(db, (u) => userAdd(u, 'Ewa', 'member', 'x'));
    runServicesCommand(db, (s) => {
      s.projects.create({ name: 'Shop' });
      return { lines: [], exitCode: 0 };
    });

    expect(runServicesCommand(db, (s) => userGrant(s, 'ola', 'shop', 'member')).lines).toEqual([
      'granted Ola member on Shop',
    ]);
    expect(runServicesCommand(db, (s) => userGrant(s, 'Ola', 'Shop', 'owner')).lines).toEqual([
      'granted Ola owner on Shop',
    ]);
    runServicesCommand(db, (s) => userGrant(s, 'Ewa', 'Shop', 'member'));
    expect(runServicesCommand(db, (s) => userAccess(s, 'Shop')).lines).toEqual([
      'Shop: open',
      'Ola\towner\tmember',
      'Ewa\tmember\tmember',
    ]);

    expect(runServicesCommand(db, (s) => userAccess(s, 'Shop', 'restricted')).lines[0]).toBe('Shop: restricted');
    const lastOwner = runServicesCommand(db, (s) => userRevoke(s, 'Ola', 'Shop'));
    expect(lastOwner.exitCode).toBe(1);
    expect(lastOwner.lines[0]).toMatch(/at least one owner/);
    const demote = runServicesCommand(db, (s) => userGrant(s, 'Ola', 'Shop', 'member'));
    expect(demote.exitCode).toBe(1);

    expect(runServicesCommand(db, (s) => userRevoke(s, 'Ewa', 'Shop')).lines).toEqual(['revoked Ewa from Shop']);
    expect(runServicesCommand(db, (s) => userAccess(s, 'Shop', 'open')).lines).toEqual([
      'Shop: open',
      'Ola\towner\tmember',
    ]);
  });

  it('unknown project / user exit 1; bad role / visibility throw', () => {
    const db = dbFile();
    runUserCommand(db, (u) => userAdd(u, 'Ola', 'member', 'x'));
    expect(runServicesCommand(db, (s) => userGrant(s, 'Ola', 'nope', 'member'))).toEqual({
      lines: ['Project not found: nope'],
      exitCode: 1,
    });
    expect(runServicesCommand(db, (s) => userGrant(s, 'nobody', 'nope', 'member')).exitCode).toBe(1);
    expect(() => parseProjectRole('admin')).toThrow(/owner, member/);
    expect(parseProjectRole('Owner')).toBe('owner');
    expect(() => parseVisibility('secret')).toThrow(/open, restricted/);
  });

  it('invite prints one link with role and project scope; unknown project exits 1', () => {
    const db = dbFile();
    runServicesCommand(db, (s) => {
      s.projects.create({ name: 'Shop' } as never);
      return { lines: [], exitCode: 0 };
    });
    const r = runServicesCommand(db, (s) =>
      userInvite(s, { role: 'viewer', projects: ['shop'], email: 'a@b.co' }, 'http://h:1/'),
    );
    expect(r.exitCode).toBe(0);
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]).toMatch(/^invite for viewer in Shop \(a@b.co\), expires /);
    const link = r.lines[1]!;
    expect(link).toMatch(/^invite link: http:\/\/h:1\/invite\/[\w-]{40,}$/);
    expect(r.lines[0]).not.toContain(link.split('/invite/')[1]!);

    const open = runServicesCommand(db, (s) => userInvite(s, { role: 'member', projects: [] }, 'http://h:1'));
    expect(open.lines[0]).toMatch(/^invite for member, expires /);

    expect(runServicesCommand(db, (s) => userInvite(s, { role: 'member', projects: ['nope'] }, 'x'))).toEqual({
      lines: ['Project not found: nope'],
      exitCode: 1,
    });
    expect(() => parseRole('boss')).toThrow(/admin, member, viewer/);
  });
});

describe('awm user email', () => {
  it('add --email, set, clear and list', () => {
    const db = dbFile();
    expect(runUserCommand(db, (u) => userAdd(u, 'Ola', 'member', 'http://x', 'Ola@Example.com')).lines[0]).toBe(
      'added Ola (member) <ola@example.com>',
    );
    expect(runUserCommand(db, (u) => userAdd(u, 'Bob', 'member', 'http://x', 'nope')).exitCode).toBe(2);
    expect(runUserCommand(db, (u) => userList(u)).lines[0]).toContain('ola@example.com');
    expect(runUserCommand(db, (u) => userSetEmail(u, 'ola', 'new@example.com')).lines).toEqual([
      'Ola email: new@example.com',
    ]);
    expect(runUserCommand(db, (u) => userSetEmail(u, 'Ola', 'bad')).exitCode).toBe(2);
    expect(runUserCommand(db, (u) => userSetEmail(u, 'Ola', 'none')).lines).toEqual(['Ola has no email']);
    expect(runUserCommand(db, (u) => userSetEmail(u, 'ghost', 'a@b.pl')).exitCode).toBe(1);
  });
});
