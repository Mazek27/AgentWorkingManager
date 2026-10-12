import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseRole, runUserCommand, userAdd, userLink, userList, userSetActive } from './user-cmd.js';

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
