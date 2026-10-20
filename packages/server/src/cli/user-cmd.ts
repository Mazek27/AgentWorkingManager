import {
  CreateInviteInput,
  CreateUserInput,
  PROJECT_MEMBER_ROLES,
  PROJECT_VISIBILITIES,
  type ProjectAccess,
  type ProjectMemberRole,
  type ProjectVisibility,
  SetMyEmailInput,
  USER_ROLES,
  type User,
  type UserRole,
} from '@awm/shared';
import { z } from 'zod';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
import { cliBus } from '../event-relay.js';
import { createServices, type IssuedToken, type Services, type UsersService } from '../services/index.js';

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
  if (!(USER_ROLES as readonly string[]).includes(role))
    throw new Error(`Role must be one of: ${USER_ROLES.join(', ')}.`);
  return role as UserRole;
}

/** `awm user add <name> --role <r>`: creates the user and prints its token and login link. */
export function userAdd(
  users: UsersService,
  name: string,
  role: UserRole,
  baseUrl: string,
  email?: string,
): UserCmdResult {
  const input = CreateUserInput.safeParse({ name, role, email });
  if (!input.success) return { lines: [z.prettifyError(input.error)], exitCode: 2 };
  const issued = users.create(input.data);
  return ok([
    `added ${issued.user.name} (${issued.user.role})${issued.user.email ? ` <${issued.user.email}>` : ''}`,
    ...issuedLines(issued, baseUrl),
  ]);
}

/** `awm user email <name> <addr|none>`: sets or clears (`none`) the user's email address. */
export function userSetEmail(users: UsersService, name: string, address: string): UserCmdResult {
  const clear = ['none', '-', ''].includes(address.trim().toLowerCase());
  const input = SetMyEmailInput.safeParse({ email: clear ? null : address });
  if (!input.success) return { lines: [z.prettifyError(input.error)], exitCode: 2 };
  const user = users.setEmail(byName(users, name).id, input.data.email);
  return ok([user.email ? `${user.name} email: ${user.email}` : `${user.name} has no email`]);
}

/** `awm user list`: one line per user (name, role, state, email, last seen). */
export function userList(users: UsersService): UserCmdResult {
  const list = users.list();
  if (list.length === 0) return ok(['no users yet (`awm user add <name>`)']);
  return ok(
    list.map((u) => {
      const state = u.deactivatedAt ? 'deactivated' : u.lastSeenAt ? `seen ${u.lastSeenAt}` : 'never signed in';
      return `${u.name}\t${u.role}${u.isBootstrap ? ' (server token)' : ''}\t${state}${u.email ? `\t${u.email}` : ''}`;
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

export function parseProjectRole(value: string): ProjectMemberRole {
  const role = value.trim().toLowerCase();
  if (!(PROJECT_MEMBER_ROLES as readonly string[]).includes(role)) {
    throw new Error(`Role must be one of: ${PROJECT_MEMBER_ROLES.join(', ')}.`);
  }
  return role as ProjectMemberRole;
}

export function parseVisibility(value: string): ProjectVisibility {
  const v = value.trim().toLowerCase();
  if (!(PROJECT_VISIBILITIES as readonly string[]).includes(v)) {
    throw new Error(`Visibility must be one of: ${PROJECT_VISIBILITIES.join(', ')}.`);
  }
  return v as ProjectVisibility;
}

/** The project named `name` (case-insensitive); NotFoundError otherwise. */
function projectByName(s: Services, name: string) {
  const project = s.projects.getByName(name.trim());
  if (!project) throw new NotFoundError('Project', name);
  return project;
}

const accessLines = (name: string, access: ProjectAccess): string[] => [
  `${name}: ${access.visibility}`,
  ...access.members.map((m) => `${m.userName}\t${m.role}\t${m.userRole}${m.active ? '' : ' (deactivated)'}`),
];

/** `awm user grant <name> <project> --role owner|member`: adds the user to the project or changes the role. */
export function userGrant(s: Services, name: string, project: string, role: ProjectMemberRole): UserCmdResult {
  const user = byName(s.users, name);
  const p = projectByName(s, project);
  s.access.setMember(p.id, user.id, role);
  return ok([`granted ${user.name} ${role} on ${p.name}`]);
}

/** `awm user revoke <name> <project>`: removes the membership. */
export function userRevoke(s: Services, name: string, project: string): UserCmdResult {
  const user = byName(s.users, name);
  const p = projectByName(s, project);
  s.access.removeMember(p.id, user.id);
  return ok([`revoked ${user.name} from ${p.name}`]);
}

/**
 * `awm user invite [--role r] [--project name...] [--email addr]`: creates a single-use invite (as the anonymous
 * owner) and prints the link, the only place the token appears.
 */
export function userInvite(
  s: Services,
  opts: { role: UserRole; projects: string[]; email?: string },
  baseUrl: string,
): UserCmdResult {
  const projectIds = [...new Set(opts.projects.map((n) => projectByName(s, n).id))];
  const input = CreateInviteInput.safeParse({ role: opts.role, projectIds, email: opts.email });
  if (!input.success) return { lines: [z.prettifyError(input.error)], exitCode: 2 };
  const { invite, linkPath } = s.invites.create(input.data);
  const scope = opts.projects.length ? ` in ${opts.projects.map((n) => projectByName(s, n).name).join(', ')}` : '';
  return ok([
    `invite for ${invite.role}${scope}${invite.email ? ` (${invite.email})` : ''}, expires ${invite.expiresAt}`,
    `invite link: ${baseUrl.replace(/\/+$/, '')}${linkPath}`,
  ]);
}

/** `awm user access <project> [--visibility open|restricted]`: optionally switches visibility, prints the members. */
export function userAccess(s: Services, project: string, visibility?: ProjectVisibility): UserCmdResult {
  const p = projectByName(s, project);
  const access = visibility ? s.access.setVisibility(p.id, visibility) : s.access.get(p.id);
  return ok(accessLines(p.name, access));
}

/**
 * Runs a command on the database file directly (like `awm purge`), so it works without a running server and
 * on a board with authentication on. Domain errors (unknown user, taken name, last admin) print and exit 1.
 */
export function runServicesCommand(dbPath: string, fn: (s: Services) => UserCmdResult): UserCmdResult {
  const { sqlite, db } = openDb(dbPath);
  try {
    return fn(createServices(db, cliBus(sqlite)));
  } catch (err) {
    if (err instanceof Error && 'status' in err) return { lines: [err.message], exitCode: 1 };
    throw err;
  } finally {
    sqlite.close();
  }
}

/** Runs a user command (see runServicesCommand). */
export function runUserCommand(dbPath: string, fn: (users: UsersService) => UserCmdResult): UserCmdResult {
  return runServicesCommand(dbPath, (s) => fn(s.users));
}
