import type { NotifyKind, PushSubscribeInput, PushSubscriptionInfo } from '@awm/shared';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { pushSubscriptions, users } from '../db/schema.js';
import { NotFoundError } from '../errors.js';
import { newId, now } from '../util.js';
import type { ServiceContext } from './context.js';
import { currentUser } from './request-user.js';

export type PushService = ReturnType<typeof createPushService>;

/** A stored subscription with its keys (for the sender only; never returned over the API). */
export type PushTarget = typeof pushSubscriptions.$inferSelect;

/** Max length of the stored `last_error`. */
const ERROR_MAX = 300;

const toInfo = (row: PushTarget): PushSubscriptionInfo => ({
  id: row.id,
  endpoint: row.endpoint,
  kinds: row.kinds,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  lastSuccessAt: row.lastSuccessAt,
  lastError: row.lastError,
});

/**
 * Browser push subscriptions (CONTRACT "Web Push"). Board-wide and keyed by the endpoint the push service gave the
 * browser: subscribing again with the same endpoint replaces its keys and kinds. A per-browser setting, so no
 * activity row and no bus event.
 */
export function createPushService(ctx: ServiceContext) {
  const { db } = ctx;

  const byEndpoint = (endpoint: string): PushTarget | null =>
    db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).get() ?? null;

  return {
    /** Upserts by endpoint; returns the stored subscription. */
    subscribe(input: PushSubscribeInput): PushSubscriptionInfo {
      const ts = now();
      const kinds = [...new Set(input.kinds)];
      const userId = currentUser()?.id ?? null;
      db.insert(pushSubscriptions)
        .values({
          id: newId(),
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          kinds,
          userId,
          createdAt: ts,
          updatedAt: ts,
        })
        .onConflictDoUpdate({
          target: pushSubscriptions.endpoint,
          set: {
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            kinds,
            userId,
            updatedAt: ts,
            lastError: null,
            consecutiveFailures: 0,
          },
        })
        .run();
      return toInfo(byEndpoint(input.endpoint)!);
    },

    /** Deletes the subscription; false when it was not stored. */
    unsubscribe(endpoint: string): boolean {
      return db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).run().changes > 0;
    },

    get(endpoint: string): PushSubscriptionInfo | null {
      const row = byEndpoint(endpoint);
      return row ? toInfo(row) : null;
    },

    /** The subscription with its keys; NotFoundError when unknown. */
    target(endpoint: string): PushTarget {
      const row = byEndpoint(endpoint);
      if (!row) throw new NotFoundError('Push subscription', endpoint);
      return row;
    },

    /**
     * Anonymous subscriptions (no user) that want `kind`: the legacy board-wide path. A signed-in user's
     * subscriptions get what the notification router sends them (`forUser`); their `kinds` are ignored.
     */
    recipients(kind: NotifyKind): PushTarget[] {
      return db
        .select()
        .from(pushSubscriptions)
        .where(
          and(
            isNull(pushSubscriptions.userId),
            sql`EXISTS (SELECT 1 FROM json_each(${pushSubscriptions.kinds}) WHERE json_each.value = ${kind})`,
          ),
        )
        .all();
    },

    /**
     * The subscriptions of every active admin; with no active admin, every subscription without a user (a new device
     * request, CONTRACT "Devices and forward-auth").
     */
    adminTargets(): PushTarget[] {
      const admins = db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, 'admin'), isNull(users.deactivatedAt)))
        .all()
        .map((u) => u.id);
      if (admins.length === 0) return db.select().from(pushSubscriptions).where(isNull(pushSubscriptions.userId)).all();
      return db.select().from(pushSubscriptions).where(inArray(pushSubscriptions.userId, admins)).all();
    },

    /** The subscriptions of one user (the router's push channel). */
    forUser(userId: string): PushTarget[] {
      return db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId)).all();
    },

    recordSuccess(id: string): void {
      db.update(pushSubscriptions)
        .set({ lastSuccessAt: now(), lastError: null, consecutiveFailures: 0 })
        .where(eq(pushSubscriptions.id, id))
        .run();
    },

    /** Records a failed send; `gone` (the push service answered 404 / 410) deletes the subscription. */
    recordFailure(id: string, error: string, gone: boolean): void {
      if (gone) {
        db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, id)).run();
        return;
      }
      db.update(pushSubscriptions)
        .set({
          lastError: error.slice(0, ERROR_MAX),
          consecutiveFailures: sql`${pushSubscriptions.consecutiveFailures} + 1`,
        })
        .where(eq(pushSubscriptions.id, id))
        .run();
    },
  };
}
