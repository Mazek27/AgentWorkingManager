import https from 'node:https';
import { isIP } from 'node:net';
import { classify, type PushPayload } from '@awm/shared';
import webpush from 'web-push';
import type { EventBus } from '../events.js';
import { logger } from '../log.js';
import type { NotificationChannelAdapter, PushService, PushTarget } from '../services/index.js';
import { blockedReason, guardedLookup, targetOf, type WebhookPolicy } from '../webhooks/ssrf.js';
import type { VapidKeys } from './vapid.js';

/** Push request deadline. */
export const PUSH_TIMEOUT_MS = 10_000;
/** How long a push service keeps an undelivered message (the browser is offline): one day. */
export const PUSH_TTL_SECONDS = 24 * 60 * 60;

/** Push services are public hosts: loopback / private targets are always refused (no `allowPrivate`). */
export const PUSH_POLICY: WebhookPolicy = { allowPrivate: false, selfPort: null };

export interface PushSendResult {
  statusCode: number;
}

/** Transport (tests inject a fake): sends one encrypted push message, rejects with `{ statusCode }` on an HTTP error. */
export type PushSendFn = (
  target: PushTarget,
  payload: string,
  opts: { urgency: 'normal' | 'high' },
) => Promise<PushSendResult>;

/** The real transport: `web-push` over an agent whose DNS lookup refuses private addresses (CONTRACT "Webhooks", SSRF). */
export function webPushSend(vapid: VapidKeys, policy: WebhookPolicy = PUSH_POLICY): PushSendFn {
  return async (target, payload, opts) => {
    const { host, port } = targetOf(new URL(target.endpoint));
    if (isIP(host)) {
      const reason = blockedReason(host, port, policy);
      if (reason) throw new Error(reason);
    }
    const agent = new https.Agent({ lookup: guardedLookup(policy, port) });
    try {
      const res = await webpush.sendNotification(
        { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
        payload,
        {
          vapidDetails: vapid,
          TTL: PUSH_TTL_SECONDS,
          urgency: opts.urgency,
          timeout: PUSH_TIMEOUT_MS,
          agent,
        },
      );
      return { statusCode: res.statusCode };
    } finally {
      agent.destroy();
    }
  };
}

/** HTTP status of a failed send (web-push's WebPushError), else undefined (network, DNS, blocked address). */
const statusOf = (err: unknown): number | undefined => {
  const code = (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof code === 'number' ? code : undefined;
};

/** Short, credential-free description of a failed send. */
export function describePushError(err: unknown): string {
  const status = statusOf(err);
  const message = err instanceof Error ? err.message : String(err);
  return status === undefined ? message : `HTTP ${status}: ${message}`;
}

/** 404 / 410 from the push service: the subscription expired or was revoked. */
export const isGone = (err: unknown) => {
  const status = statusOf(err);
  return status === 404 || status === 410;
};

export interface PushSenderOptions {
  send: PushSendFn;
  /** Project name for the notification body (omitted when unknown). */
  projectName?: (projectId: string) => string | undefined;
  /**
   * Whether a subscription may get a notification of `projectId` (CONTRACT "Project access": only users who see the
   * project); absent = every subscription.
   */
  canReceive?: (target: PushTarget, projectId: string) => boolean;
  /** Error sink (default logger). */
  onError?: (err: unknown) => void;
}

export interface PushSender {
  start(): void;
  /** Stops listening and waits for the sends in flight. */
  stop(): Promise<void>;
  /** Sends `payload` to every subscription of the user (the router's push channel); fire and forget. */
  sendToUser(userId: string, payload: PushPayload): void;
  /** Sends `payload` to the given subscriptions (read when called); fire and forget. */
  sendTo(targetsOf: () => PushTarget[], payload: PushPayload): void;
  /** Sends a test message to one subscription; rejects with the push service's error. */
  sendTest(target: PushTarget): Promise<void>;
  /** Resolves once nothing is in flight (tests). */
  idle(): Promise<void>;
}

/**
 * Web Push sender (CONTRACT "Web Push"): on every committed `activity.added` event of this process it classifies the
 * event with the shared notification rules (`classify`) and sends the payload to every subscription that wants its
 * kind, for anonymous subscriptions only; a signed-in user's subscriptions get what the notification router sends them
 * (`sendToUser`, via `pushChannelAdapter`). Fire and forget: nothing is queued or retried (the push service itself holds a message for an offline browser
 * up to PUSH_TTL_SECONDS); 404 / 410 deletes the subscription. Each event is emitted only by the process that made the
 * change, so blue/green colours never send it twice.
 */
export function createPushSender(
  push: Pick<PushService, 'recipients' | 'forUser' | 'recordSuccess' | 'recordFailure'>,
  bus: EventBus,
  opts: PushSenderOptions,
): PushSender {
  const onError = opts.onError ?? ((err: unknown) => logger('push').error('push sender failed', { err }));
  const inFlight = new Set<Promise<void>>();
  let unsubscribe: (() => void) | undefined;

  const track = (p: Promise<void>) => {
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  };

  async function deliver(target: PushTarget, payload: PushPayload): Promise<void> {
    try {
      await opts.send(target, JSON.stringify(payload), {
        urgency: payload.kind === 'needsInput' || payload.kind === 'device' ? 'high' : 'normal',
      });
      push.recordSuccess(target.id);
    } catch (err) {
      push.recordFailure(target.id, describePushError(err), isGone(err));
    }
  }

  /** `projectId`: the legacy path's project, checked with `canReceive` (the router checks access itself). */
  function fanOut(targetsOf: () => PushTarget[], payload: PushPayload, projectId?: string) {
    let targets: PushTarget[];
    try {
      targets = targetsOf();
      if (opts.canReceive && projectId !== undefined) targets = targets.filter((t) => opts.canReceive!(t, projectId));
    } catch (err) {
      onError(err);
      return;
    }
    for (const target of targets) track(deliver(target, payload).catch(onError));
  }

  return {
    start() {
      if (unsubscribe) return;
      unsubscribe = bus.subscribe((ev) => {
        if (ev.type !== 'activity.added' || !ev.activity) return;
        const projectName = opts.projectName?.(ev.projectId);
        const spec = classify(ev, projectName === undefined ? {} : { projectName });
        if (!spec) return;
        fanOut(
          () => push.recipients(spec.kind),
          { kind: spec.kind, title: spec.title, body: spec.body, tag: spec.tag, url: spec.url },
          ev.projectId,
        );
      });
    },

    sendToUser(userId, payload) {
      fanOut(() => push.forUser(userId), payload);
    },

    sendTo(targetsOf, payload) {
      fanOut(targetsOf, payload);
    },

    async stop() {
      unsubscribe?.();
      unsubscribe = undefined;
      await Promise.allSettled([...inFlight]);
    },

    async sendTest(target) {
      const payload: PushPayload = {
        kind: 'test',
        title: 'AWM test notification',
        body: 'Push notifications are working.',
        tag: 'awm-test',
        url: '/',
      };
      try {
        await opts.send(target, JSON.stringify(payload), { urgency: 'normal' });
      } catch (err) {
        push.recordFailure(target.id, describePushError(err), isGone(err));
        throw err;
      }
      push.recordSuccess(target.id);
    },

    async idle() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
  };
}

/**
 * The notification router's `push` channel (CONTRACT "Watchers and notifications"): sends the routed notification to
 * every subscription of the recipient once the producer's transaction commits (`afterCommit`), never on rollback.
 */
export function pushChannelAdapter(
  sender: Pick<PushSender, 'sendToUser'>,
  afterCommit: (fn: () => void) => void,
): NotificationChannelAdapter {
  return {
    channel: 'push',
    deliver(recipient, event) {
      const payload: PushPayload = {
        kind: event.kind,
        title: event.title,
        body: event.body,
        tag: event.tag,
        url: event.url,
      };
      afterCommit(() => sender.sendToUser(recipient.userId, payload));
    },
  };
}
