import { createHash, randomBytes } from 'node:crypto';
import type { CreateUserInput, UpdateUserInput, User, UserRole } from '@awm/shared';
import { and, asc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { users } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ServiceContext } from './context.js';
import { currentUser, type RequestUser } from './request-user.js';
import { activeUserNames } from './task-queries.js';

/** `lastSeenAt` is written at most this often per user (every authenticated request would otherwise write). */
export const USER_SEEN_THROTTLE_MS = 60_000;

/** Name of the bootstrap user (the server token) unless taken. */
export const BOOTSTRAP_USER_NAME = 'admin';

/** sha256 hex of a token: the only form a user token is stored in. */
export const hashToken = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

/** A new user token: 32 random bytes, base64url (43 characters), like the server token. */
const newToken = () => randomBytes(32).toString('base64url');

/** The login path of a token: the web UI logs in from `#token=` and scrubs it from the address bar. */
export const loginPath = (token: string) => `/#token=${encodeURIComponent(token)}`;

type Row = typeof users.$inferSelect;

const toUser = ({ tokenHash: _tokenHash, ...row }: Row): User => row;

/**
 * The user as `viewer` may see it (CONTRACT "Users"): `email` only for an admin, the anonymous local owner (`null`
 * viewer) or the user itself, else `null`. Apply to every User payload that leaves the server over REST.
 */
export function maskUser(user: User, viewer: RequestUser | null = currentUser()): User {
  if (user.email === null || viewer === null || viewer.role === 'admin' || viewer.id === user.id) return user;
  return { ...user, email: null };
}

/** `maskUser` for an `IssuedToken` (the user inside it). */
export function maskIssued(issued: IssuedToken, viewer: RequestUser | null = currentUser()): IssuedToken {
  return { ...issued, user: maskUser(issued.user, viewer) };
}

export interface IssuedToken {
  user: User;
  token: string;
  loginPath: string;
}

export type UsersService = ReturnType<typeof createUsersService>;

/**
 * Named users (CONTRACT "Users"): the humans behind the UI. Global (not per project), so no activity rows and no bus
 * events; the UI refetches after its own writes. Tokens are stored as sha256 hex only and returned once when issued.
 */
export function createUsersService(ctx: ServiceContext, opts: { now?: () => number } = {}) {
  const { db } = ctx;
  const clock = opts.now ?? Date.now;

  const row = (id: string): Row | undefined => db.select().from(users).where(eq(users.id, id)).get();

  const mustRow = (id: string): Row => {
    const r = row(id);
    if (!r) throw new NotFoundError('User', id);
    return r;
  };

  const byName = (name: string): Row | undefined =>
    db.select().from(users).where(sql`${users.name} = ${name.trim()} collate nocase`).get();

  const activeAdmins = () =>
    db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, 'admin'), isNull(users.deactivatedAt)))
      .all();

  const assertNameFree = (name: string, exceptId?: string) => {
    const other = byName(name);
    if (other && other.id !== exceptId) throw new ConflictError(`A user named "${other.name}" already exists`);
  };

  const activeNames = (): string[] => activeUserNames(db);

  /** In-process listeners of `onChange` (no bus events: users are global). */
  const listeners = new Set<(userId: string) => void>();
  /** Notifies the `onChange` listeners once the surrounding transaction commits (dropped on rollback). */
  const changed = (userId: string) =>
    ctx.afterCommit(() => {
      for (const fn of [...listeners]) fn(userId);
    });

  /** The active user holding `token` (one read on the unique token index), else null. */
  const identify = (token: string): RequestUser | null => {
    const r = db
      .select()
      .from(users)
      .where(eq(users.tokenHash, hashToken(token)))
      .get();
    return r && !r.deactivatedAt ? { id: r.id, name: r.name, role: r.role } : null;
  };

  return {
    /** Every user (deactivated ones too), by name. */
    list(): User[] {
      return db
        .select()
        .from(users)
        .orderBy(asc(sql`lower(${users.name})`))
        .all()
        .map(toUser);
    },

    get(id: string): User | null {
      const r = row(id);
      return r ? toUser(r) : null;
    },

    mustGet(id: string): User {
      return toUser(mustRow(id));
    },

    /** Names of the active users, sorted case-insensitively (register_agent `users`). */
    activeNames,

    /**
     * Registers an in-process listener called with the user id after a committed change that can affect a session's
     * access: `update` (rename, role, deactivate / reactivate, email), `issueToken`, `ensureBootstrap`. The WebSocket
     * hub uses it to re-check its open sockets at once. Returns the unsubscribe function. Changes made by another
     * process on the same DB (the CLI, the other blue/green colour) are not seen here.
     */
    onChange(listener: (userId: string) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** The active user named `name` (case-insensitive); NotFoundError listing the valid names otherwise. */
    resolveActive(name: string): User {
      const r = byName(name);
      if (!r || r.deactivatedAt) {
        const names = activeNames();
        throw new NotFoundError(
          'User',
          name,
          names.length ? `active users: ${names.join(', ')}` : 'no named users on this board',
        );
      }
      return toUser(r);
    },

    /** Creates a user and issues its first token. ConflictError when the name is taken. */
    create(input: CreateUserInput): IssuedToken {
      const name = input.name.trim();
      const token = newToken();
      const user = ctx.mutate(() => {
        assertNameFree(name);
        return db
          .insert(users)
          .values({
            id: newId(),
            name,
            tokenHash: hashToken(token),
            role: input.role ?? 'member',
            email: input.email ?? null,
            isBootstrap: false,
            createdAt: now(),
          })
          .returning()
          .get();
      });
      return { user: toUser(user), token, loginPath: loginPath(token) };
    },

    /**
     * Renames, changes the role, deactivates (`active: false`) or reactivates a user. The bootstrap user cannot be
     * demoted or deactivated (it is the server token; change the token file instead), and the last active admin
     * cannot lose the role or be deactivated.
     */
    update(id: string, input: UpdateUserInput): User {
      return ctx.mutate(() => {
        const cur = mustRow(id);
        const demote = input.role !== undefined && input.role !== 'admin';
        const deactivate = input.active === false && cur.deactivatedAt === null;
        if (cur.isBootstrap && (demote || deactivate)) {
          throw new ConflictError('The bootstrap user (the server token) stays an active admin');
        }
        if (
          cur.role === 'admin' &&
          cur.deactivatedAt === null &&
          (demote || deactivate) &&
          activeAdmins().length <= 1
        ) {
          throw new ConflictError('At least one active admin must remain');
        }
        if (input.name !== undefined) assertNameFree(input.name, id);
        const patch: Partial<Row> = {};
        if (input.name !== undefined) patch.name = input.name.trim();
        if (input.role !== undefined) patch.role = input.role;
        if (input.email !== undefined) patch.email = input.email;
        if (input.active === false && cur.deactivatedAt === null) patch.deactivatedAt = now();
        if (input.active === true) patch.deactivatedAt = null;
        if (Object.keys(patch).length === 0) return toUser(cur);
        changed(id);
        return toUser(db.update(users).set(patch).where(eq(users.id, id)).returning().get()!);
      });
    },

    /** Sets (or, with null, clears) the user's email address; `email` is already normalised by `EmailSchema`. */
    setEmail(id: string, email: string | null): User {
      return this.update(id, { email });
    },

    /** Issues a new token (a new login link); the old one stops working. Not for the bootstrap user. */
    issueToken(id: string): IssuedToken {
      const token = newToken();
      const user = ctx.mutate(() => {
        const cur = mustRow(id);
        if (cur.isBootstrap)
          throw new InvalidInputError('The bootstrap user logs in with the server token (~/.awm/token)');
        changed(id);
        return db
          .update(users)
          .set({ tokenHash: hashToken(token) })
          .where(eq(users.id, id))
          .returning()
          .get()!;
      });
      return { user: toUser(user), token, loginPath: loginPath(token) };
    },

    /**
     * The active user holding `token`, else null. Touches `lastSeenAt` at most every USER_SEEN_THROTTLE_MS (a single
     * conditional UPDATE, no read-modify-write).
     */
    authenticate(token: string): RequestUser | null {
      const user = identify(token);
      if (!user) return null;
      const t = clock();
      const cutoff = new Date(t - USER_SEEN_THROTTLE_MS).toISOString();
      db.update(users)
        .set({ lastSeenAt: new Date(t).toISOString() })
        .where(and(eq(users.id, user.id), or(isNull(users.lastSeenAt), lt(users.lastSeenAt, cutoff))))
        .run();
      return user;
    },

    /**
     * The active user holding `token`, else null, without touching `lastSeenAt` (one indexed read): for re-checking
     * a credential that is already in use, e.g. an open WebSocket's on every heartbeat.
     */
    identify,

    /** True when at least one active user exists (login is possible even with authentication off). */
    hasActiveUsers(): boolean {
      return db.select({ id: users.id }).from(users).where(isNull(users.deactivatedAt)).limit(1).get() !== undefined;
    },

    /**
     * Makes the server token the bootstrap admin's token (CONTRACT "Users": the existing `~/.awm/token` becomes the
     * first admin). Idempotent, so both blue/green colours may run it: an existing bootstrap user only gets the hash
     * (and is reactivated / promoted if needed); otherwise one is created as `admin` (`admin-2`, ... when taken). A
     * plain user already holding this token is turned into the bootstrap user.
     */
    ensureBootstrap(token: string): User {
      const hash = hashToken(token);
      return ctx.mutate(() => {
        const holder = db.select().from(users).where(eq(users.tokenHash, hash)).get();
        const boot = db.select().from(users).where(eq(users.isBootstrap, true)).get();
        if (holder && boot && holder.id !== boot.id)
          db.update(users).set({ isBootstrap: false }).where(eq(users.id, boot.id)).run();
        const target = holder ?? boot;
        if (target) {
          changed(target.id);
          return toUser(
            db
              .update(users)
              .set({ tokenHash: hash, isBootstrap: true, role: 'admin', deactivatedAt: null })
              .where(eq(users.id, target.id))
              .returning()
              .get()!,
          );
        }
        let name = BOOTSTRAP_USER_NAME;
        for (let i = 2; byName(name); i++) name = `${BOOTSTRAP_USER_NAME}-${i}`;
        return toUser(
          db
            .insert(users)
            .values({
              id: newId(),
              name,
              tokenHash: hash,
              role: 'admin' as UserRole,
              isBootstrap: true,
              createdAt: now(),
            })
            .returning()
            .get(),
        );
      });
    },
  };
}
