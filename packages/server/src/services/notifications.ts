import {
  type Activity,
  defaultNotificationSettings,
  effectiveNotificationSetting,
  type InAppNotification,
  type MarkNotificationsReadInput,
  type MyNotificationSettings,
  NOTIFICATION_FEED_LIMIT_MAX,
  NOTIFY_KIND_META,
  type NotificationChannel,
  type NotificationFeed,
  type NotificationReason,
  type NotificationSettings,
  type NotifyKind,
  notificationFromActivity,
  type ProjectNotificationOverride,
  parseStoredNotificationSettings,
  type Status,
} from '@awm/shared';
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { notifications, projects, subtasks, tasks, userNotificationSettings, users, webhooks } from '../db/schema.js';
import { InvalidInputError, NotFoundError } from '../errors.js';
import { logger } from '../log.js';
import { newId, now } from '../util.js';
import type { AccessService } from './access.js';
import type { ActivityService, RecordActivityOptions } from './activity.js';
import type { ServiceContext } from './context.js';
import { currentUser } from './request-user.js';
import type { WatchersService } from './watchers.js';

export type { NotificationReason } from '@awm/shared';

/** One notification for the router (CONTRACT "Watchers and notifications"). Producers build it and call `notify`. */
export interface NotificationEvent {
  kind: NotifyKind;
  projectId: string;
  taskId?: string | null;
  subtaskId?: string | null;
  /** The activity row behind it, if any (tag `awm-<activityId>` dedupes with the browser path). */
  activityId?: string | null;
  /** Who caused it; the actor user (`userId`) is never notified about their own change. */
  actor: { agentId: string | null; agentName: string | null; userId: string | null; userName: string | null };
  /** Users who always get it (question `toUser`, @mention): reason `direct`. */
  directUserIds?: readonly string[];
  title: string;
  body: string;
  url: string;
  tag: string;
  status?: Status;
}

/** A resolved recipient with the channels their settings give this kind. */
export interface Recipient {
  userId: string;
  userName: string;
  reason: NotificationReason;
  channels: NotificationChannel[];
}

/** A delivery channel other than the built-in `inApp`. */
export interface NotificationChannelAdapter {
  channel: NotificationChannel;
  /**
   * Called inside the producer's transaction (in its own savepoint; an error is logged and rolls back only this
   * delivery). Durable channels insert their outbox row here; others defer side effects with `ctx.afterCommit`.
   * `notificationId` is the in-app row of this recipient, or null when `inApp` is not among their channels.
   */
  deliver(recipient: Recipient, event: NotificationEvent, notificationId: string | null): void;
}

export interface NotificationRouter {
  /**
   * Resolves the recipients, writes the in-app rows, calls the channel adapters and queues `notification.changed`.
   * Call it inside `ctx.mutate` (the producer's transaction); it runs in a savepoint and never throws (an error is
   * logged and drops only the notification). Returns the recipients ([] after an error).
   */
  notify(event: NotificationEvent): Recipient[];
  /** Pure resolution, no writes. */
  resolve(event: NotificationEvent): Recipient[];
  /** Registers a channel adapter (one per channel; `inApp` is built in). Returns the unregister function. */
  registerChannel(adapter: NotificationChannelAdapter): () => void;
}

/** Read notifications older than this are pruned; unread ones stay (up to the per-user cap). */
export const NOTIFICATION_READ_RETENTION_DAYS = 30;
/** Newest notifications kept per user. */
export const NOTIFICATION_MAX_PER_USER = 500;
const GLOBAL_SCOPE = '*';
// rowid breaks ties between rows written in the same millisecond (insertion order).
const rowid = sql<number>`${notifications}.rowid`;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FeedQuery {
  unread?: boolean;
  /** Only this kind (`unreadCount` stays global). */
  kind?: NotifyKind;
  limit?: number;
  /** A notification id: only older rows (keyset on `createdAt`, then insertion order). */
  before?: string;
}

export type NotificationsService = ReturnType<typeof createNotificationsService>;

export function createNotificationsService(
  ctx: ServiceContext,
  deps: {
    activity: ActivityService;
    watchers: WatchersService;
    access: Pick<AccessService, 'userCanSee' | 'assertProject' | 'visibleProjectIds'>;
  },
) {
  const { db } = ctx;
  const adapters = new Map<NotificationChannel, NotificationChannelAdapter>();

  const changed = (projectId: string, userId: string) => ctx.emit({ type: 'notification.changed', projectId, userId });

  /** Settings rows of `userIds` for the global scope and `projectId`. */
  function settingsOf(userIds: string[], projectId: string) {
    const out = new Map<
      string,
      { global: NotificationSettings | null; override: ProjectNotificationOverride | null }
    >();
    if (userIds.length === 0) return out;
    const rows = db
      .select()
      .from(userNotificationSettings)
      .where(
        and(
          inArray(userNotificationSettings.userId, userIds),
          inArray(userNotificationSettings.scope, [GLOBAL_SCOPE, projectId]),
        ),
      )
      .all();
    for (const row of rows) {
      const entry = out.get(row.userId) ?? { global: null, override: null };
      const parsed = parseStoredNotificationSettings(row.settings);
      if (row.scope === GLOBAL_SCOPE) entry.global = { kinds: parsed.kinds };
      else entry.override = parsed;
      out.set(row.userId, entry);
    }
    return out;
  }

  function resolve(event: NotificationEvent): Recipient[] {
    const meta = NOTIFY_KIND_META[event.kind];
    if (event.taskId) {
      const task = db.select({ deletedAt: tasks.deletedAt }).from(tasks).where(eq(tasks.id, event.taskId)).get();
      if (!task || task.deletedAt !== null) return [];
    }
    const direct = new Set(event.directUserIds ?? []);
    const watching = new Set(meta.taskScoped && event.taskId ? deps.watchers.activeWatcherIds(event.taskId) : []);
    // Every active user is a candidate: a kind set to `all` tasks reaches users who neither watch nor are addressed.
    const candidates = db
      .select({ id: users.id, name: users.name })
      .from(users)
      .where(isNull(users.deactivatedAt))
      .all();
    const settings = settingsOf(
      candidates.map((u) => u.id),
      event.projectId,
    );
    const out: Recipient[] = [];
    for (const user of candidates) {
      if (event.actor.userId && user.id === event.actor.userId) continue;
      const s = settings.get(user.id);
      const effective = effectiveNotificationSetting(event.kind, s?.global, s?.override);
      if (effective.muted || effective.channels.length === 0) continue;
      const reason: NotificationReason | null = direct.has(user.id)
        ? 'direct'
        : watching.has(user.id)
          ? 'watching'
          : meta.directOnly
            ? null
            : effective.scope === 'all'
              ? 'subscribed'
              : null;
      if (!reason) continue;
      // Project access: a user who cannot see the project (restricted, not a member) is never notified about it.
      if (!deps.access.userCanSee(user.id, event.projectId)) continue;
      out.push({ userId: user.id, userName: user.name, reason, channels: effective.channels });
    }
    return out;
  }

  function notify(event: NotificationEvent): Recipient[] {
    try {
      return ctx.mutate(() => {
        const recipients = resolve(event);
        const createdAt = now();
        for (const r of recipients) {
          let notificationId: string | null = null;
          if (r.channels.includes('inApp')) {
            notificationId = newId();
            db.insert(notifications)
              .values({
                id: notificationId,
                userId: r.userId,
                projectId: event.projectId,
                taskId: event.taskId ?? null,
                subtaskId: event.subtaskId ?? null,
                activityId: event.activityId ?? null,
                kind: event.kind,
                reason: r.reason,
                title: event.title,
                body: event.body,
                url: event.url,
                actorName: event.actor.agentName ?? event.actor.userName ?? null,
                createdAt,
                readAt: null,
              })
              .run();
            changed(event.projectId, r.userId);
          }
          for (const adapter of adapters.values()) {
            if (!r.channels.includes(adapter.channel)) continue;
            try {
              ctx.mutate(() => adapter.deliver(r, event, notificationId));
            } catch (err) {
              logger('outbox').error('notification channel failed', { channel: adapter.channel, err });
            }
          }
        }
        return recipients;
      });
    } catch (err) {
      logger('outbox').error('notification routing failed', { err });
      return [];
    }
  }

  /** Producer: notifications for activity rows (`activity.onRecorded`, registered after auto-watch). */
  function fromActivity(row: Activity, opts: RecordActivityOptions): void {
    try {
      const taskTitle = row.taskId
        ? db.select({ t: tasks.title }).from(tasks).where(eq(tasks.id, row.taskId)).get()?.t
        : undefined;
      const subtaskTitle = row.subtaskId
        ? db.select({ t: subtasks.title }).from(subtasks).where(eq(subtasks.id, row.subtaskId)).get()?.t
        : undefined;
      const projectName = db.select({ n: projects.name }).from(projects).where(eq(projects.id, row.projectId)).get()?.n;
      const draft = notificationFromActivity(row, {
        ...(taskTitle !== undefined ? { taskTitle } : {}),
        ...(subtaskTitle !== undefined ? { subtaskTitle } : {}),
        ...(projectName !== undefined ? { projectName } : {}),
        ...(opts.isNew !== undefined ? { isNew: opts.isNew } : {}),
      });
      if (!draft) return;
      notify({
        ...draft,
        projectId: row.projectId,
        taskId: row.taskId,
        subtaskId: row.subtaskId,
        activityId: row.id,
        actor: { agentId: row.agentId, agentName: row.agentName, userId: row.userId, userName: row.userName },
      });
    } catch (err) {
      logger('outbox').error('notification producer failed', { err });
    }
  }

  deps.activity.onRecorded(fromActivity);

  /**
   * WHERE part limiting the user's rows to projects they currently see (rows of hidden projects are kept, so they
   * come back if access returns). undefined = no filter; the request's own user keeps an OAuth token's projectScope.
   */
  function visibleFilter(
    userId: string,
    column: typeof notifications.projectId | typeof webhooks.projectId = notifications.projectId,
  ) {
    const me = currentUser();
    let principal = me && me.id === userId ? me : null;
    if (!principal) {
      const u = db
        .select({ id: users.id, name: users.name, role: users.role })
        .from(users)
        .where(eq(users.id, userId))
        .get();
      if (!u) return sql`0`;
      principal = { id: u.id, name: u.name, role: u.role };
    }
    const visible = deps.access.visibleProjectIds(principal);
    if (visible === '*') return undefined;
    return visible.size === 0 ? sql`0` : inArray(column, [...visible]);
  }

  function unreadCount(userId: string): number {
    return (
      db
        .select({ n: sql<number>`count(*)` })
        .from(notifications)
        .where(and(eq(notifications.userId, userId), isNull(notifications.readAt), visibleFilter(userId)))
        .get()?.n ?? 0
    );
  }

  const toNotification = (row: typeof notifications.$inferSelect): InAppNotification => ({
    id: row.id,
    projectId: row.projectId,
    taskId: row.taskId,
    subtaskId: row.subtaskId,
    activityId: row.activityId,
    kind: row.kind,
    reason: row.reason,
    title: row.title,
    body: row.body,
    url: row.url,
    actorName: row.actorName,
    createdAt: row.createdAt,
    readAt: row.readAt,
  });

  function mySettings(userId: string): MyNotificationSettings {
    const rows = db.select().from(userNotificationSettings).where(eq(userNotificationSettings.userId, userId)).all();
    let global: NotificationSettings = { kinds: {} };
    const projectOverrides: MyNotificationSettings['projects'] = [];
    for (const row of rows) {
      const parsed = parseStoredNotificationSettings(row.settings);
      if (row.scope === GLOBAL_SCOPE) global = { kinds: parsed.kinds };
      else projectOverrides.push({ projectId: row.scope, override: parsed });
    }
    projectOverrides.sort((a, b) => a.projectId.localeCompare(b.projectId));
    const personalWebhookProjectIds = db
      .selectDistinct({ projectId: webhooks.projectId })
      .from(webhooks)
      .where(and(eq(webhooks.userId, userId), eq(webhooks.enabled, true), visibleFilter(userId, webhooks.projectId)))
      .all()
      .map((r) => r.projectId)
      .sort();
    return { global, projects: projectOverrides, defaults: defaultNotificationSettings(), personalWebhookProjectIds };
  }

  function upsertSettings(userId: string, scope: string, settings: unknown) {
    db.insert(userNotificationSettings)
      .values({ userId, scope, settings, updatedAt: now() })
      .onConflictDoUpdate({
        target: [userNotificationSettings.userId, userNotificationSettings.scope],
        set: { settings, updatedAt: now() },
      })
      .run();
  }

  /** 404 for an unknown project or one the request's user cannot see (CONTRACT "Project access"). */
  function mustProject(projectId: string) {
    const p = db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get();
    if (!p) throw new NotFoundError('Project', projectId);
    deps.access.assertProject(projectId);
  }

  /** Any project id for `notification.changed` of a global change (the WS hub routes it by user, not project). */
  const anyProjectId = () => db.select({ id: projects.id }).from(projects).limit(1).get()?.id;

  const router: NotificationRouter = {
    notify,
    resolve,
    registerChannel(adapter) {
      if (adapter.channel === 'inApp') throw new Error('The inApp channel is built in');
      if (adapters.has(adapter.channel)) throw new Error(`A ${adapter.channel} channel is already registered`);
      adapters.set(adapter.channel, adapter);
      return () => {
        if (adapters.get(adapter.channel) === adapter) adapters.delete(adapter.channel);
      };
    },
  };

  return {
    ...router,

    /**
     * Defers `fn` until the producer's transaction commits (dropped on rollback): for channel adapters registered
     * outside the services (e.g. Web Push in `server.ts`).
     */
    afterCommit(fn: () => void): void {
      ctx.afterCommit(fn);
    },

    /** The user's feed, newest first (CONTRACT "Watchers and notifications"); `nextBefore` = id for the next page. */
    feed(userId: string, query: FeedQuery = {}): NotificationFeed {
      const limit = Math.min(Math.max(query.limit ?? 50, 1), NOTIFICATION_FEED_LIMIT_MAX);
      let keyset;
      if (query.before !== undefined) {
        const ref = db
          .select({ createdAt: notifications.createdAt, rowid })
          .from(notifications)
          .where(and(eq(notifications.userId, userId), eq(notifications.id, query.before)))
          .get();
        if (!ref) throw new InvalidInputError(`Unknown notification id for before: ${query.before}`);
        keyset = or(
          lt(notifications.createdAt, ref.createdAt),
          and(eq(notifications.createdAt, ref.createdAt), lt(rowid, ref.rowid)),
        );
      }
      const rows = db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.userId, userId),
            query.unread ? isNull(notifications.readAt) : undefined,
            query.kind ? eq(notifications.kind, query.kind) : undefined,
            keyset,
            visibleFilter(userId),
          ),
        )
        .orderBy(desc(notifications.createdAt), desc(rowid))
        .limit(limit + 1)
        .all();
      const page = rows.slice(0, limit);
      return {
        notifications: page.map(toNotification),
        unreadCount: unreadCount(userId),
        nextBefore: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
      };
    },

    unreadCount,

    /** Marks the given (or all) unread notifications of the user read; emits `notification.changed` per project. */
    markRead(userId: string, input: MarkNotificationsReadInput): { unreadCount: number } {
      ctx.mutate(() => {
        const scope = and(
          eq(notifications.userId, userId),
          isNull(notifications.readAt),
          'ids' in input ? inArray(notifications.id, input.ids) : undefined,
        );
        const affected = db
          .selectDistinct({ projectId: notifications.projectId })
          .from(notifications)
          .where(scope)
          .all();
        if (affected.length === 0) return;
        db.update(notifications).set({ readAt: now() }).where(scope).run();
        for (const { projectId } of affected) changed(projectId, userId);
      });
      return { unreadCount: unreadCount(userId) };
    },

    getSettings: mySettings,

    /** Replaces the user's global settings. */
    setGlobal(userId: string, settings: NotificationSettings): MyNotificationSettings {
      ctx.mutate(() => {
        upsertSettings(userId, GLOBAL_SCOPE, { kinds: settings.kinds });
        const projectId = anyProjectId();
        if (projectId) changed(projectId, userId);
      });
      return mySettings(userId);
    },

    /** Replaces the user's override for one project (404 unknown project). */
    setProjectOverride(
      userId: string,
      projectId: string,
      override: ProjectNotificationOverride,
    ): MyNotificationSettings {
      ctx.mutate(() => {
        mustProject(projectId);
        upsertSettings(userId, projectId, { kinds: override.kinds, muted: override.muted });
        changed(projectId, userId);
      });
      return mySettings(userId);
    },

    /** Removes the user's override for one project (the global settings apply again); 404 unknown project. */
    deleteProjectOverride(userId: string, projectId: string): MyNotificationSettings {
      ctx.mutate(() => {
        mustProject(projectId);
        const res = db
          .delete(userNotificationSettings)
          .where(and(eq(userNotificationSettings.userId, userId), eq(userNotificationSettings.scope, projectId)))
          .run();
        if (res.changes > 0) changed(projectId, userId);
      });
      return mySettings(userId);
    },

    /**
     * Retention: deletes read notifications older than NOTIFICATION_READ_RETENTION_DAYS and everything beyond the
     * newest NOTIFICATION_MAX_PER_USER per user. Returns the number of rows removed. No events (old rows only).
     */
    prune(nowMs = Date.now()): number {
      const cutoff = new Date(nowMs - NOTIFICATION_READ_RETENTION_DAYS * DAY_MS).toISOString();
      return ctx.mutate(() => {
        const old = db
          .delete(notifications)
          .where(and(isNotNull(notifications.readAt), lt(notifications.createdAt, cutoff)))
          .run().changes;
        const over = db.$client
          .prepare(
            `DELETE FROM notifications WHERE id IN (
               SELECT id FROM (
                 SELECT id, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC, rowid DESC) AS n FROM notifications
               ) WHERE n > ?
             )`,
          )
          .run(NOTIFICATION_MAX_PER_USER).changes;
        return old + over;
      });
    },
  };
}
