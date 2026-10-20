import { randomBytes } from 'node:crypto';
import type { CreateInviteInput, Invite, InvitePreview, InviteStatus, UserRole } from '@awm/shared';
import { INVITE_TTL_MS } from '@awm/shared';
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { invites, projectMembers, projects, users } from '../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors.js';
import { escapeHtml } from '../mail/templates.js';
import { newId } from '../util.js';
import type { AccessService, Principal } from './access.js';
import type { ActivityService } from './activity.js';
import type { Actor, ServiceContext } from './context.js';
import type { MailService } from './mail.js';
import { currentUser, runAsUser } from './request-user.js';
import { hashToken, type IssuedToken, type UsersService } from './users.js';

type Row = typeof invites.$inferSelect;

/** `create` / `resend`: the invite plus its new token (shown once) and the link path. REST adds `emailed` via `deliver`. */
export interface IssuedInvite {
  invite: Invite;
  token: string;
  linkPath: string;
}

/** What `deliver` reports: whether the link was queued for e-mail and, if queuing failed, why. */
export interface InviteDelivery {
  emailed: boolean;
  emailError?: string;
}

export type InvitesService = ReturnType<typeof createInvitesService>;

/** A new invite token: 32 random bytes (256 bits), base64url, like user tokens. */
const newToken = () => randomBytes(32).toString('base64url');

/** The web page that accepts an invite: `/invite/<token>` (prefix it with the board's origin). */
export const inviteLinkPath = (token: string) => `/invite/${token}`;

/** 409 texts of an invite that cannot be accepted (CONTRACT "Invites"). */
export const INVITE_CONFLICT: Record<Exclude<InviteStatus, 'pending'>, string> = {
  expired: 'This invite has expired',
  accepted: 'This invite was already used',
  revoked: 'This invite was revoked',
};

export const INVITE_FORBIDDEN = 'Forbidden: only an admin or a project owner can invite';
export const INVITE_ADMIN_FORBIDDEN = 'Forbidden: only an admin can invite admins';
export const INVITE_NEEDS_PROJECT = 'Forbidden: a project owner must invite into at least one project they own';

const isAdmin = (p: Principal): boolean => p === null || p.role === 'admin';

/**
 * Invite links (CONTRACT "Invites"): single-use, expiring (INVITE_TTL_MS) links that create a user with the invite's
 * role and project memberships. Only the sha256 of the token is stored, so the link is returned once (create /
 * resend). Status is derived at read: accepted (usedAt) > revoked > expired > pending; an invite whose creator was
 * deactivated (or, for an admin invite, is no longer an admin) counts as expired. Users are global, so only invites
 * scoped to projects write activity (one row per project). `now` is injectable for expiry tests.
 */
export function createInvitesService(
  ctx: ServiceContext,
  deps: { users: UsersService; access: AccessService; activity: ActivityService; mail: MailService },
  opts: {
    now?: () => number;
    /** SMTP is configured: only then `deliver` queues a mail. */
    mailEnabled?: boolean;
    /** The board's public base URL (`AWM_PUBLIC_URL` / the listening URL); `deliver` falls back to its `origin` argument. */
    publicUrl?: () => string | null | undefined;
  } = {},
) {
  const { db } = ctx;
  const clock = opts.now ?? Date.now;
  const iso = (ms: number) => new Date(ms).toISOString();

  const who = (principal: Principal | undefined): Principal => (principal === undefined ? currentUser() : principal);

  const byId = (id: string): Row | undefined => db.select().from(invites).where(eq(invites.id, id)).get();
  const byToken = (token: string): Row | undefined =>
    db
      .select()
      .from(invites)
      .where(eq(invites.tokenHash, hashToken(token)))
      .get();

  /** Unknown token: the message never echoes the token. */
  const mustByToken = (token: string): Row => {
    const row = byToken(token);
    if (!row) throw new NotFoundError('Invite', 'unknown or replaced link');
    return row;
  };

  const userRow = (id: string) => db.select().from(users).where(eq(users.id, id)).get();

  /** The creator can no longer grant this invite: deactivated / deleted, or an admin invite from a non-admin. */
  function creatorLapsed(row: Row): boolean {
    if (row.createdBy === null) return false;
    const creator = userRow(row.createdBy);
    if (!creator || creator.deactivatedAt) return true;
    return row.role === 'admin' && creator.role !== 'admin';
  }

  function statusOf(row: Row, t = clock()): InviteStatus {
    if (row.usedAt) return 'accepted';
    if (row.revokedAt) return 'revoked';
    if (Date.parse(row.expiresAt) <= t || creatorLapsed(row)) return 'expired';
    return 'pending';
  }

  /** Still-existing projects of `ids` with their names, in the invite's order. */
  function existingProjects(ids: readonly string[]): Array<{ id: string; name: string }> {
    if (ids.length === 0) return [];
    const rows = db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(inArray(projects.id, [...ids]))
      .all();
    const byPid = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => byPid.get(id) ?? []);
  }

  function toInvite(row: Row, t = clock()): Invite {
    const creator = row.createdBy ? userRow(row.createdBy) : undefined;
    return {
      id: row.id,
      role: row.role,
      projectIds: row.projectIds,
      projects: existingProjects(row.projectIds),
      email: row.email,
      createdBy: row.createdBy ? { id: row.createdBy, name: creator?.name ?? row.createdBy } : null,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      usedAt: row.usedAt,
      usedByUserId: row.usedByUserId,
      usedByName: row.usedByUserId ? (userRow(row.usedByUserId)?.name ?? null) : null,
      revokedAt: row.revokedAt,
      status: statusOf(row, t),
    };
  }

  /** Owner of at least one project (within the principal's project scope, if any). */
  function ownsAnyProject(p: NonNullable<Principal>): boolean {
    const owned = db
      .select({ projectId: projectMembers.projectId })
      .from(projectMembers)
      .where(and(eq(projectMembers.userId, p.id), eq(projectMembers.role, 'owner')))
      .all();
    return owned.some((r) => p.projectScope === undefined || p.projectScope.includes(r.projectId));
  }

  /** Whether the principal may create invites (`AuthMe.canInvite`): anonymous, an admin or an owner of any project. */
  function canInvite(principal?: Principal): boolean {
    const p = who(principal);
    if (p === null || p.role === 'admin') return true;
    if (p.role === 'viewer') return false;
    return ownsAnyProject(p);
  }

  /**
   * Admin / anonymous: any role, any (existing, visible) projects, may be unscoped. Anyone else: role member or
   * viewer only, at least one project, every project managed by them (`access.assertManage`: hidden or unknown ->
   * 404, not an owner -> 403).
   */
  function assertMayInvite(p: Principal, role: UserRole, projectIds: readonly string[]): void {
    if (!isAdmin(p) && !canInvite(p)) throw new ForbiddenError(INVITE_FORBIDDEN);
    for (const pid of projectIds) deps.access.assertManage(pid, p);
    if (isAdmin(p)) return;
    if (role === 'admin') throw new ForbiddenError(INVITE_ADMIN_FORBIDDEN);
    if (projectIds.length === 0) throw new ForbiddenError(INVITE_NEEDS_PROJECT);
  }

  /** resend / revoke: admin / anonymous any invite; an inviter only their own (others' answer 404 like unknown ids). */
  function mustManageable(id: string, p: Principal): Row {
    if (!isAdmin(p) && !canInvite(p)) throw new ForbiddenError(INVITE_FORBIDDEN);
    const row = byId(id);
    if (!row || (!isAdmin(p) && row.createdBy !== p!.id)) throw new NotFoundError('Invite', id);
    return row;
  }

  function recordInvited(row: Row, actor: Actor): void {
    for (const pid of existingProjects(row.projectIds).map((x) => x.id)) {
      deps.activity.record({
        projectId: pid,
        agentId: actor?.agentId,
        type: 'user.invited',
        payload: { inviteId: row.id, role: row.role, email: row.email },
      });
    }
  }

  return {
    canInvite,
    statusOf,

    /**
     * E-mails a fresh link (create / resend) when the invite has an address and SMTP is on. The mail goes through the
     * asynchronous outbox (`mail.enqueueMessage`); a failure to queue keeps the invite and is returned as `emailError`.
     * Neither the token nor the link is logged or put into activity (only the outbox row stores the body).
     */
    deliver(issued: IssuedInvite, origin?: string): InviteDelivery {
      const { invite } = issued;
      if (!opts.mailEnabled || !invite.email) return { emailed: false };
      try {
        const base = (opts.publicUrl?.() || origin || '').replace(/\/+$/, '');
        const link = base + issued.linkPath;
        const inviter = invite.createdBy?.name;
        const expires = invite.expiresAt.slice(0, 10);
        const projectNames = invite.projects.map((p) => p.name);
        const lines = [
          inviter ? `${inviter} invited you to AWM.` : 'You have been invited to AWM.',
          `Role: ${invite.role}`,
          ...(projectNames.length > 0 ? [`Projects: ${projectNames.join(', ')}`] : []),
          '',
          `Open this link to join (it works once and expires on ${expires}):`,
          link,
        ];
        const html =
          `<p>${escapeHtml(inviter ? `${inviter} invited you to AWM.` : 'You have been invited to AWM.')}</p>` +
          `<p>Role: ${escapeHtml(invite.role)}` +
          (projectNames.length > 0 ? `<br>Projects: ${escapeHtml(projectNames.join(', '))}` : '') +
          '</p>' +
          `<p><a href="${escapeHtml(link)}">Accept the invite</a><br>` +
          `<small>It works once and expires on ${escapeHtml(expires)}.</small></p>`;
        deps.mail.enqueueMessage({
          to: invite.email,
          subject: `${inviter ?? 'Someone'} invited you to AWM`,
          text: lines.join('\n'),
          html,
        });
        return { emailed: true };
      } catch (err) {
        return { emailed: false, emailError: err instanceof Error ? err.message : 'Could not queue the e-mail' };
      }
    },

    /** Creates an invite (CONTRACT "Invites"); the token is returned only here and by `resend`. */
    create(input: CreateInviteInput, actor?: Actor): IssuedInvite {
      const p = who(undefined);
      const role = input.role ?? 'member';
      const projectIds = [...new Set(input.projectIds ?? [])];
      const email = input.email?.trim() || null;
      const token = newToken();
      return ctx.mutate(() => {
        assertMayInvite(p, role, projectIds);
        const t = clock();
        const row = db
          .insert(invites)
          .values({
            id: newId(),
            tokenHash: hashToken(token),
            role,
            projectIds,
            email,
            createdBy: p?.id ?? null,
            createdAt: iso(t),
            expiresAt: iso(t + INVITE_TTL_MS),
          })
          .returning()
          .get();
        recordInvited(row, actor);
        return { invite: toInvite(row, t), token, linkPath: inviteLinkPath(token) };
      });
    },

    /** Newest first: admin / anonymous every invite, anyone else the ones they created. */
    list(principal?: Principal): Invite[] {
      const p = who(principal);
      if (!isAdmin(p) && !canInvite(p)) throw new ForbiddenError(INVITE_FORBIDDEN);
      const q = db.select().from(invites);
      const rows = (isAdmin(p) ? q : q.where(eq(invites.createdBy, p!.id)))
        .orderBy(desc(invites.createdAt), desc(sql`${invites}.rowid`))
        .all();
      const t = clock();
      return rows.map((r) => toInvite(r, t));
    },

    /** One invite by id, same visibility as `list`. */
    get(id: string, principal?: Principal): Invite {
      const p = who(principal);
      return toInvite(mustManageable(id, p));
    },

    /** Public: what the invitee sees before accepting, for every status. NotFoundError for an unknown token. */
    preview(token: string): InvitePreview {
      const row = mustByToken(token);
      const creator = row.createdBy ? userRow(row.createdBy) : undefined;
      return {
        status: statusOf(row),
        role: row.role,
        invitedBy: row.createdBy ? (creator?.name ?? null) : null,
        expiresAt: row.expiresAt,
        projects: existingProjects(row.projectIds).map(({ name }) => ({ name })),
        email: row.email,
      };
    },

    /**
     * Public: creates the user (invite role), adds it as `member` of every still-existing project and marks the
     * invite used, all in one transaction. Not pending -> ConflictError (INVITE_CONFLICT); a taken name ->
     * ConflictError and the invite stays usable. The conditional UPDATE makes a concurrent second accept fail.
     */
    accept(token: string, name: string): IssuedToken {
      return ctx.mutate(() => {
        const row = mustByToken(token);
        const t = clock();
        const status = statusOf(row, t);
        if (status !== 'pending') throw new ConflictError(INVITE_CONFLICT[status]);
        const issued = deps.users.create({ name, role: row.role });
        const changed = db
          .update(invites)
          .set({ usedAt: iso(t), usedByUserId: issued.user.id })
          .where(
            and(
              eq(invites.id, row.id),
              isNull(invites.usedAt),
              isNull(invites.revokedAt),
              gt(invites.expiresAt, iso(t)),
            ),
          )
          .run().changes;
        if (changed === 0) throw new ConflictError(INVITE_CONFLICT.accepted);
        const newUser = { id: issued.user.id, name: issued.user.name, role: issued.user.role };
        // Attributed to the new user, not to the anonymous request.
        runAsUser(newUser, () => {
          for (const { id: pid } of existingProjects(row.projectIds)) {
            deps.access.addMember(pid, newUser.id, 'member');
            deps.activity.record({
              projectId: pid,
              type: 'invite.accepted',
              payload: { inviteId: row.id, userId: newUser.id, userName: newUser.name },
            });
          }
        });
        return issued;
      });
    },

    /**
     * New link (the old one stops working) and a new expiry; pending or expired invites only. When the creator has
     * lapsed (deactivated / no longer admin), the resender becomes the inviter so the new link works.
     */
    resend(id: string, actor?: Actor): IssuedInvite {
      const p = who(undefined);
      const token = newToken();
      return ctx.mutate(() => {
        const row = mustManageable(id, p);
        const status = statusOf(row);
        if (status === 'accepted' || status === 'revoked') throw new ConflictError(INVITE_CONFLICT[status]);
        if (!isAdmin(p))
          assertMayInvite(
            p,
            row.role,
            existingProjects(row.projectIds).map((x) => x.id),
          );
        const t = clock();
        const next = db
          .update(invites)
          // A lapsed creator would keep the new link dead: whoever resends it becomes its inviter.
          .set({
            tokenHash: hashToken(token),
            expiresAt: iso(t + INVITE_TTL_MS),
            ...(creatorLapsed(row) ? { createdBy: p?.id ?? null } : {}),
          })
          .where(eq(invites.id, id))
          .returning()
          .get()!;
        recordInvited(next, actor);
        return { invite: toInvite(next, t), token, linkPath: inviteLinkPath(token) };
      });
    },

    /** Kills a pending invite. */
    revoke(id: string): Invite {
      const p = who(undefined);
      return ctx.mutate(() => {
        const row = mustManageable(id, p);
        const status = statusOf(row);
        if (status !== 'pending') throw new ConflictError(INVITE_CONFLICT[status]);
        const t = clock();
        const next = db
          .update(invites)
          .set({ revokedAt: iso(t) })
          .where(eq(invites.id, id))
          .returning()
          .get()!;
        return toInvite(next, t);
      });
    },
  };
}
