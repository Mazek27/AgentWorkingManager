import { randomBytes } from 'node:crypto';
import {
  type ApproveDeviceInput,
  BOARD_EVENT_PROJECT_ID,
  DEVICE_CODE_TTL_MS,
  DEVICE_PENDING_MAX,
  DEVICE_SEEN_THROTTLE_MS,
  DEVICE_SESSION_RENEW_MS,
  DEVICE_SESSION_TOKEN_PREFIX,
  DEVICE_TOKEN_PREFIX,
  type Device,
  type DeviceList,
  type DeviceRequestState,
  type DeviceSession,
} from '@awm/shared';
import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { deviceCodes, deviceSessions, devices, users } from '../db/schema.js';
import { ConflictError, InvalidInputError, NotFoundError, RateLimitedError } from '../errors.js';
import { newId } from '../util.js';
import type { ServiceContext } from './context.js';
import { currentUser } from './request-user.js';
import { hashToken } from './users.js';

type Row = typeof devices.$inferSelect;
type SessionRow = typeof deviceSessions.$inferSelect;

export type DevicesService = ReturnType<typeof createDevicesService>;

/** 32 random bytes, base64url (43 chars): device tokens, session tokens, request secrets and callback codes. */
const randomSecret = () => randomBytes(32).toString('base64url');

/** User agent strings are cut to this length. */
export const DEVICE_USER_AGENT_MAX = 300;
/** `device_codes` rows older than this are deleted by `sweepCodes` (no correctness depends on it). */
export const DEVICE_CODE_RETENTION_MS = 24 * 60 * 60 * 1000;

export const DEVICE_ALREADY_REGISTERED = 'This device is already registered';
export const DEVICE_TOO_MANY_PENDING = 'Too many pending device requests';
export const DEVICE_INVALID_CODE = 'Invalid or expired code';

/** A new pending request: the state for the answer and the secret for the `awm_device_request` cookie (shown once). */
export interface CreatedDeviceRequest {
  state: DeviceRequestState;
  secret: string;
}

/**
 * `pollRequest`: the state, the device token when this poll issued it (`awm_device` cookie), and whether the request
 * cookie should be cleared (token issued, or the request was rejected).
 */
export interface PolledDeviceRequest {
  state: DeviceRequestState;
  token?: string;
  clearRequestCookie: boolean;
}

/** What `forwardAuth` was given (all optional; the HTTP layer extracts them from the proxied request). */
export interface ForwardAuthInput {
  /** The Bearer value of `Authorization` (any value; only `awmd_...` is considered). */
  bearer?: string | undefined;
  /** The `awm_device_session` cookie. */
  sessionCookie?: string | undefined;
  /** The original (service) host, lowercase without port; undefined when there is none. */
  host?: string | undefined;
  /** For `last_ip` display only. */
  ip?: string | undefined;
}

/** `ok`: let it in (`renew` = the session is due for renewal); otherwise not authorized by a credential. */
export type ForwardAuthResult =
  | { ok: true; deviceName: string; userName: string | null; renew: boolean; via: 'bearer' | 'session' }
  | { ok: false };

/** Hooks fired after a committed new pending request (Web Push to the admins). */
export type DeviceRequestListener = (device: Device) => void;

/**
 * Devices and forward-auth (CONTRACT "Devices and forward-auth"): a browser asks for access (`createRequest`), an admin
 * approves it, the next poll (`pollRequest`) issues the global device token once, and the device then gets one session
 * per service host through a one-time callback code (`mintCode` / `consumeCode`). `forwardAuth` checks a request for
 * Caddy `forward_auth`, reading the device status on every call (a revoke blocks every host at once). Only sha256 hex
 * hashes of tokens, secrets and codes are stored. Every write emits the board-wide `device.changed`; no activity rows.
 * `now` is injectable for tests (code expiry, session renewal, `last_seen` throttling).
 */
export function createDevicesService(ctx: ServiceContext, opts: { now?: () => number } = {}) {
  const { db } = ctx;
  const clock = opts.now ?? Date.now;
  const iso = (ms: number) => new Date(ms).toISOString();
  const listeners = new Set<DeviceRequestListener>();

  const emitChanged = (deviceId: string) =>
    ctx.emit({ type: 'device.changed', projectId: BOARD_EVENT_PROJECT_ID, deviceId });

  const row = (id: string): Row | undefined => db.select().from(devices).where(eq(devices.id, id)).get();
  const mustRow = (id: string): Row => {
    const r = row(id);
    if (!r) throw new NotFoundError('Device', id);
    return r;
  };

  const userName = (id: string | null): { id: string; name: string } | null => {
    if (!id) return null;
    const u = db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, id)).get();
    return u ?? null;
  };

  const toSession = (s: SessionRow): DeviceSession => ({
    id: s.id,
    host: s.host,
    createdAt: s.createdAt,
    lastSeenAt: s.lastSeenAt,
    lastIp: s.lastIp,
    revokedAt: s.revokedAt,
  });

  /** Newest `lastSeenAt` first (never seen last), then newest `createdAt`. */
  const sessionOrder = (a: SessionRow, b: SessionRow) =>
    (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? '') || b.createdAt.localeCompare(a.createdAt);

  function toDevice(r: Row, sessions: SessionRow[] = sessionsOf([r.id]).get(r.id) ?? []): Device {
    return {
      id: r.id,
      name: r.name,
      status: r.status,
      user: userName(r.userId),
      approvedBy: userName(r.approvedByUserId),
      createdAt: r.createdAt,
      approvedAt: r.approvedAt,
      tokenIssuedAt: r.tokenIssuedAt,
      rejectedAt: r.rejectedAt,
      revokedAt: r.revokedAt,
      lastSeenAt: r.lastSeenAt,
      lastIp: r.lastIp,
      userAgent: r.userAgent,
      sessions: [...sessions].sort(sessionOrder).map(toSession),
    };
  }

  function sessionsOf(ids: string[]): Map<string, SessionRow[]> {
    const out = new Map<string, SessionRow[]>();
    if (ids.length === 0) return out;
    for (const s of db.select().from(deviceSessions).where(inArray(deviceSessions.deviceId, ids)).all()) {
      const list = out.get(s.deviceId);
      if (list) list.push(s);
      else out.set(s.deviceId, [s]);
    }
    return out;
  }

  const stateOf = (r: Row, extra: Partial<DeviceRequestState> = {}): DeviceRequestState => ({
    status: r.status,
    deviceId: r.id,
    name: r.name,
    ...extra,
  });

  /** The device holding the global token `token` (`awmd_...`), whatever its status; undefined otherwise. */
  function byDeviceToken(token: string | undefined): Row | undefined {
    if (!token?.startsWith(DEVICE_TOKEN_PREFIX)) return undefined;
    return db
      .select()
      .from(devices)
      .where(eq(devices.tokenHash, hashToken(token)))
      .get();
  }

  /** Writes `last_seen_at` / `last_ip` of the device at most once per DEVICE_SEEN_THROTTLE_MS (one conditional UPDATE). */
  function touchDevice(id: string, ip: string | undefined, t = clock()): void {
    const cutoff = iso(t - DEVICE_SEEN_THROTTLE_MS);
    db.update(devices)
      .set({ lastSeenAt: iso(t), ...(ip ? { lastIp: ip } : {}) })
      .where(and(eq(devices.id, id), or(isNull(devices.lastSeenAt), lt(devices.lastSeenAt, cutoff))))
      .run();
  }

  function touchSession(id: string, ip: string | undefined, t = clock()): void {
    const cutoff = iso(t - DEVICE_SEEN_THROTTLE_MS);
    db.update(deviceSessions)
      .set({ lastSeenAt: iso(t), ...(ip ? { lastIp: ip } : {}) })
      .where(
        and(eq(deviceSessions.id, id), or(isNull(deviceSessions.lastSeenAt), lt(deviceSessions.lastSeenAt, cutoff))),
      )
      .run();
  }

  const pendingCount = (): number =>
    db.select({ n: sql<number>`count(*)` }).from(devices).where(eq(devices.status, 'pending')).get()?.n ?? 0;

  return {
    /** Called after a committed new pending request (the Web Push to the admins); returns the unsubscribe function. */
    onRequest(listener: DeviceRequestListener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Every device: pending first, then newest first; each with its sessions. */
    list(): DeviceList {
      const rows = db
        .select()
        .from(devices)
        .orderBy(sql`CASE WHEN ${devices.status} = 'pending' THEN 0 ELSE 1 END`, sql`${devices.createdAt} DESC`)
        .all();
      const sessions = sessionsOf(rows.map((r) => r.id));
      return { devices: rows.map((r) => toDevice(r, sessions.get(r.id) ?? [])) };
    },

    get(id: string): Device {
      return toDevice(mustRow(id));
    },

    pendingCount,

    /** The approved device holding the global token, else undefined (no `last_seen` write). */
    approvedByToken(token: string | undefined): Device | undefined {
      const r = byDeviceToken(token);
      return r && r.status === 'approved' ? toDevice(r) : undefined;
    },

    /**
     * Whether `token` is a device token that no longer works (unknown, rejected or revoked device): `/devices/connect`
     * clears such a stale `awm_device` cookie.
     */
    isStaleToken(token: string | undefined): boolean {
      if (!token) return false;
      const r = byDeviceToken(token);
      return !r || r.status !== 'approved';
    },

    /**
     * `POST /api/devices/request`: a new `pending` device with a fresh request secret. 409 when `currentDeviceToken`
     * belongs to an approved device; 429 (RateLimitedError) when DEVICE_PENDING_MAX requests are already pending.
     */
    createRequest(input: {
      name: string;
      userAgent?: string | undefined;
      ip?: string | undefined;
      currentDeviceToken?: string | undefined;
    }): CreatedDeviceRequest {
      const name = input.name.trim();
      if (!name) throw new InvalidInputError('Device name is required');
      const current = byDeviceToken(input.currentDeviceToken);
      if (current && current.status === 'approved') throw new ConflictError(DEVICE_ALREADY_REGISTERED);
      const secret = randomSecret();
      const created = ctx.mutate(() => {
        if (pendingCount() >= DEVICE_PENDING_MAX) throw new RateLimitedError(DEVICE_TOO_MANY_PENDING, 60);
        const id = newId();
        db.insert(devices)
          .values({
            id,
            name,
            status: 'pending',
            requestSecretHash: hashToken(secret),
            createdAt: iso(clock()),
            lastIp: input.ip ?? null,
            userAgent: input.userAgent ? input.userAgent.slice(0, DEVICE_USER_AGENT_MAX) : null,
          })
          .run();
        emitChanged(id);
        const device = toDevice(mustRow(id), []);
        ctx.afterCommit(() => {
          for (const l of [...listeners]) l(device);
        });
        return device;
      });
      return { state: { status: 'pending', deviceId: created.id, name: created.name }, secret };
    },

    /**
     * `GET /api/devices/request`: the state of the request holding `secret`. An approved device whose token is not
     * issued yet gets it now, once (the secret is cleared in the same transaction, so a second poll answers `none`).
     */
    pollRequest(secret: string | undefined): PolledDeviceRequest {
      if (!secret) return { state: { status: 'none' }, clearRequestCookie: false };
      const hash = hashToken(secret);
      return ctx.mutate(() => {
        const r = db.select().from(devices).where(eq(devices.requestSecretHash, hash)).get();
        if (!r) return { state: { status: 'none' }, clearRequestCookie: false };
        if (r.status === 'approved' && r.tokenHash === null) {
          const token = DEVICE_TOKEN_PREFIX + randomSecret();
          const changed = db
            .update(devices)
            .set({ tokenHash: hashToken(token), tokenIssuedAt: iso(clock()), requestSecretHash: null })
            .where(and(eq(devices.id, r.id), isNull(devices.tokenHash), eq(devices.status, 'approved')))
            .run().changes;
          if (changed === 0) return { state: { status: 'none' }, clearRequestCookie: true };
          emitChanged(r.id);
          return { state: stateOf(r, { connected: true }), token, clearRequestCookie: true };
        }
        return { state: stateOf(r), clearRequestCookie: r.status === 'rejected' };
      });
    },

    /** Approves a `pending` device for `input.userId` (an active user; null = none), else the approving user. */
    approve(id: string, input: ApproveDeviceInput = {}): Device {
      return ctx.mutate(() => {
        const r = mustRow(id);
        if (r.status !== 'pending') throw new ConflictError(`Device is ${r.status}, not pending`);
        const approver = currentUser();
        let userId: string | null;
        if (input.userId === undefined) userId = approver?.id ?? null;
        else if (input.userId === null) userId = null;
        else {
          const u = db
            .select({ id: users.id, deactivatedAt: users.deactivatedAt })
            .from(users)
            .where(eq(users.id, input.userId))
            .get();
          if (!u || u.deactivatedAt) throw new InvalidInputError(`User not found or deactivated: ${input.userId}`);
          userId = u.id;
        }
        db.update(devices)
          .set({ status: 'approved', userId, approvedAt: iso(clock()), approvedByUserId: approver?.id ?? null })
          .where(eq(devices.id, id))
          .run();
        emitChanged(id);
        return toDevice(mustRow(id));
      });
    },

    reject(id: string): Device {
      return ctx.mutate(() => {
        const r = mustRow(id);
        if (r.status !== 'pending') throw new ConflictError(`Device is ${r.status}, not pending`);
        db.update(devices)
          .set({ status: 'rejected', rejectedAt: iso(clock()) })
          .where(eq(devices.id, id))
          .run();
        emitChanged(id);
        return toDevice(mustRow(id));
      });
    },

    /** Revokes an `approved` device: its token stops working and every live session is revoked, at once. */
    revoke(id: string): Device {
      return ctx.mutate(() => {
        const r = mustRow(id);
        if (r.status !== 'approved') throw new ConflictError(`Device is ${r.status}, not approved`);
        const ts = iso(clock());
        db.update(devices).set({ status: 'revoked', revokedAt: ts, tokenHash: null }).where(eq(devices.id, id)).run();
        db.update(deviceSessions)
          .set({ revokedAt: ts })
          .where(and(eq(deviceSessions.deviceId, id), isNull(deviceSessions.revokedAt)))
          .run();
        emitChanged(id);
        return toDevice(mustRow(id));
      });
    },

    rename(id: string, name: string): Device {
      return ctx.mutate(() => {
        mustRow(id);
        db.update(devices).set({ name: name.trim() }).where(eq(devices.id, id)).run();
        emitChanged(id);
        return toDevice(mustRow(id));
      });
    },

    /** Deletes the device with its sessions and codes (cascade); a live device is blocked like a revoke. */
    remove(id: string): void {
      ctx.mutate(() => {
        mustRow(id);
        db.delete(devices).where(eq(devices.id, id)).run();
        emitChanged(id);
      });
    },

    /** Revokes one host session of the device (404 for an unknown or foreign session id). */
    revokeSession(id: string, sessionId: string): Device {
      return ctx.mutate(() => {
        mustRow(id);
        const s = db
          .select()
          .from(deviceSessions)
          .where(and(eq(deviceSessions.id, sessionId), eq(deviceSessions.deviceId, id)))
          .get();
        if (!s) throw new NotFoundError('Device session', sessionId);
        if (s.revokedAt === null) {
          db.update(deviceSessions)
            .set({ revokedAt: iso(clock()) })
            .where(eq(deviceSessions.id, sessionId))
            .run();
          emitChanged(id);
        }
        return toDevice(mustRow(id));
      });
    },

    /**
     * A one-time callback code for an approved device, bound to the service host and the exact `rd`
     * (DEVICE_CODE_TTL_MS). Stored as a hash in the DB, so the other blue/green colour can consume it.
     */
    mintCode(deviceId: string, host: string, rd: string): string {
      const code = randomSecret();
      const t = clock();
      db.insert(deviceCodes)
        .values({
          codeHash: hashToken(code),
          deviceId,
          host,
          rd,
          createdAt: iso(t),
          expiresAt: iso(t + DEVICE_CODE_TTL_MS),
        })
        .run();
      return code;
    },

    /**
     * `GET /__awm/callback`: consumes the code (unused, unexpired, same host and rd, approved device) and replaces
     * the device's live session on `host` with a new one. Returns the new session token, or null when the code is
     * not valid (nothing changes).
     */
    consumeCode(code: string | undefined, host: string, rd: string, ip?: string): string | null {
      if (!code) return null;
      const t = clock();
      return ctx.mutate(() => {
        const c = db
          .select()
          .from(deviceCodes)
          .where(eq(deviceCodes.codeHash, hashToken(code)))
          .get();
        if (!c || c.usedAt !== null || Date.parse(c.expiresAt) <= t || c.host !== host || c.rd !== rd) return null;
        const d = row(c.deviceId);
        if (!d || d.status !== 'approved') return null;
        const used = db
          .update(deviceCodes)
          .set({ usedAt: iso(t) })
          .where(and(eq(deviceCodes.codeHash, c.codeHash), isNull(deviceCodes.usedAt)))
          .run().changes;
        if (used === 0) return null;
        db.update(deviceSessions)
          .set({ revokedAt: iso(t) })
          .where(
            and(eq(deviceSessions.deviceId, d.id), eq(deviceSessions.host, host), isNull(deviceSessions.revokedAt)),
          )
          .run();
        const token = DEVICE_SESSION_TOKEN_PREFIX + randomSecret();
        db.insert(deviceSessions)
          .values({
            id: newId(),
            deviceId: d.id,
            host,
            tokenHash: hashToken(token),
            createdAt: iso(t),
            lastSeenAt: iso(t),
            lastIp: ip ?? null,
          })
          .run();
        emitChanged(d.id);
        return token;
      });
    },

    /**
     * Forward-auth check (CONTRACT "`GET /api/forward-auth`" checks 1 and 2): a Bearer device token of an approved
     * device, else a live session cookie for `host` of an approved device (`renew` when it is older than
     * DEVICE_SESSION_RENEW_MS). The device status is read on every call. On success `last_seen_at` / `last_ip` of
     * the device (and the session) are written at most once per DEVICE_SEEN_THROTTLE_MS. Never emits events.
     */
    forwardAuth(input: ForwardAuthInput): ForwardAuthResult {
      const t = clock();
      const byBearer = byDeviceToken(input.bearer);
      if (byBearer && byBearer.status === 'approved') {
        touchDevice(byBearer.id, input.ip, t);
        return {
          ok: true,
          deviceName: byBearer.name,
          userName: userName(byBearer.userId)?.name ?? null,
          renew: false,
          via: 'bearer',
        };
      }
      const cookie = input.sessionCookie;
      if (!input.host || !cookie?.startsWith(DEVICE_SESSION_TOKEN_PREFIX)) return { ok: false };
      const s = db
        .select()
        .from(deviceSessions)
        .where(eq(deviceSessions.tokenHash, hashToken(cookie)))
        .get();
      if (!s || s.revokedAt !== null || s.host !== input.host) return { ok: false };
      const d = row(s.deviceId);
      if (!d || d.status !== 'approved') return { ok: false };
      touchDevice(d.id, input.ip, t);
      touchSession(s.id, input.ip, t);
      return {
        ok: true,
        deviceName: d.name,
        userName: userName(d.userId)?.name ?? null,
        renew: Date.parse(s.createdAt) <= t - DEVICE_SESSION_RENEW_MS,
        via: 'session',
      };
    },

    /** Touches `last_seen_at` of a device (throttled), e.g. on a `/devices/connect` visit. */
    touch(id: string, ip?: string): void {
      touchDevice(id, ip);
    },

    /** Deletes callback codes older than DEVICE_CODE_RETENTION_MS; returns how many. */
    sweepCodes(): number {
      const cutoff = iso(clock() - DEVICE_CODE_RETENTION_MS);
      return db.delete(deviceCodes).where(lt(deviceCodes.createdAt, cutoff)).run().changes;
    },
  };
}
