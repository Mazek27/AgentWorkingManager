import { CreateUserInput, USER_ROLES, type User, type UserRole } from '@awm/shared';
import { z } from 'zod';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { NotFoundError } from '../errors.js';
import { createServices, type IssuedToken, type UsersService } from '../services/index.js';

/** A user command's outcome: the lines to print and the exit code. */
export interface UserCmdResult {
  lines: string[];
  exitCode: number;
}

const ok = (lines: string[]): UserCmdResult => ({ lines, exitCode: 0 });

/** The user named `name` (case-insensitive, deactivated ones too); NotFoundError otherwise. */
function byName(users: UsersService, name: string): User {
  const wanted = name.trim().toLowerCase();
  const user = users.list().find((u) => u.name.toLowerCase() === wanted);
  if (!user) throw new NotFoundError('User', name);
  return user;
}

const issuedLines = (issued: IssuedToken, baseUrl: string): string[] => [
  `token: ${issued.token}`,
  `login link: ${baseUrl.replace(/\/+$/, '')}${issued.loginPath}`,
  'The token is shown only now; `awm user link <name>` issues a new one (the old one stops working).',
];

export function parseRole(value: string): UserRole {
  const role = value.trim().toLowerCase();
  if (!(USER_ROLES as readonly string[]).includes(role)) throw new Error(`Role must be one of: ${USER_ROLES.join(', ')}.`);
  return role as UserRole;
}

/** `awm user add <name> --role <r>`: creates the user and prints its token and login link. */
export function userAdd(users: UsersService, name: string, role: UserRole, baseUrl: string): UserCmdResult {
  const input = CreateUserInput.safeParse({ name, role });
  if (!input.success) return { lines: [z.prettifyError(input.error)], exitCode: 2 };
  const issued = users.create(input.data);
  return ok([`added ${issued.user.name} (${issued.user.role})`, ...issuedLines(issued, baseUrl)]);
}

/** `awm user list`: one line per user (name, role, state, last seen). */
export function userList(users: UsersService): UserCmdResult {
  const list = users.list();
  if (list.length === 0) return ok(['no users yet (`awm user add <name>`)']);
  return ok(
    list.map((u) => {
      const state = u.deactivatedAt ? 'deactivated' : u.lastSeenAt ? `seen ${u.lastSeenAt}` : 'never signed in';
      return `${u.name}\t${u.role}${u.isBootstrap ? ' (server token)' : ''}\t${state}`;
    }),
  );
}

/** `awm user link <name>`: issues a new token (the old one stops working). */
export function userLink(users: UsersService, name: string, baseUrl: string): UserCmdResult {
  const issued = users.issueToken(byName(users, name).id);
  return ok([`new login link for ${issued.user.name}`, ...issuedLines(issued, baseUrl)]);
}

/** `awm user deactivate|activate <name>`. */
export function userSetActive(users: UsersService, name: string, active: boolean): UserCmdResult {
  const user = users.update(byName(users, name).id, { active });
  return ok([`${user.name} is ${active ? 'active' : 'deactivated'}`]);
}

/**
 * Runs a user command on the database file directly (like `awm purge`), so it works without a running server and
 * on a board with authentication on. Domain errors (unknown user, taken name, last admin) print and exit 1.
 */
export function runUserCommand(dbPath: string, fn: (users: UsersService) => UserCmdResult): UserCmdResult {
  const { sqlite, db } = openDb(dbPath);
  try {
    return fn(createServices(db, new EventBus()).users);
  } catch (err) {
    if (err instanceof Error && 'status' in err) return { lines: [err.message], exitCode: 1 };
    throw err;
  } finally {
    sqlite.close();
  }
}
