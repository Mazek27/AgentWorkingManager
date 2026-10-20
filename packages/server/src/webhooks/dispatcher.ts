import { WEBHOOK_LIMITS, type WebhookDelivery } from '@awm/shared';
import type { EventBus } from '../events.js';
import { logger } from '../log.js';
import type { DeliveryJob, WebhooksService } from '../services/index.js';
import { serverVersion } from '../util.js';
import { buildRequest, classifyError, classifyResponse, httpSend, type SendFn } from './send.js';
import type { WebhookPolicy } from './ssrf.js';

export const DISPATCH_MAX_IDLE_MS = 30_000;
export const DELIVERY_LEASE_MS = 30_000;
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export interface WebhookDispatcherOptions {
  /** Read on every send (startServer fills `selfPort` once it listens). */
  policy: WebhookPolicy;
  /** Deliveries in flight across all webhooks (default 4; always at most one per webhook). */
  concurrency?: number;
  /** Request deadline (default WEBHOOK_LIMITS.timeoutMs). */
  timeoutMs?: number;
  /** Lease of a claimed delivery; an expired lease (crash, stop) sends it again (default 30 s). */
  leaseMs?: number;
  /** Transport (tests inject a fake). */
  send?: SendFn;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Error sink (default logger). */
  onError?: (err: unknown) => void;
}

export interface WebhookDispatcher {
  start(): void;
  /** Stops claiming, aborts in-flight requests (their leases expire, so they are resent after a restart). */
  stop(): Promise<void>;
  /** Schedules a claim pass on the next tick. */
  kick(): void;
  /**
   * Sends this pending delivery now (`/test`) and resolves with its state after the first attempt, or as it is
   * when the dispatcher is not running or the attempt takes longer than `timeoutMs + 1 s`.
   */
  deliverNow(deliveryId: string): Promise<WebhookDelivery>;
  /** Resolves once nothing is in flight (tests). */
  idle(): Promise<void>;
}

/**
 * Background sender of the webhook outbox (CONTRACT "Webhooks"), started by `startServer` only. Wakes on
 * committed `activity.added` / `webhook.changed` events and on a timer at the earliest due delivery (capped at
 * 30 s, so rows written by another process are picked up). Network I/O never runs inside a transaction:
 * `claimDue` (tx) -> send (async) -> `recordAttempt` (tx). Prunes the delivery log hourly.
 */
export function createWebhookDispatcher(
  webhooks: Pick<
    WebhooksService,
    'claimDue' | 'claimById' | 'recordAttempt' | 'recoverExpiredLeases' | 'prune' | 'nextWakeAt' | 'getDeliverySummary'
  >,
  bus: EventBus,
  opts: WebhookDispatcherOptions,
): WebhookDispatcher {
  const concurrency = opts.concurrency ?? 4;
  const timeoutMs = opts.timeoutMs ?? WEBHOOK_LIMITS.timeoutMs;
  const leaseMs = opts.leaseMs ?? DELIVERY_LEASE_MS;
  const send = opts.send ?? httpSend;
  const clock = opts.now ?? Date.now;
  const onError = opts.onError ?? ((err: unknown) => logger('webhooks').error('webhook dispatcher failed', { err }));
  const userAgent = `AWM-Webhook/${serverVersion()}`;

  let running = false;
  let scheduled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastPrune = 0;
  let unsubscribe: (() => void) | undefined;
  const inFlight = new Map<string, Promise<void>>();
  const aborts = new Map<string, AbortController>();

  async function run(job: DeliveryJob): Promise<void> {
    const controller = new AbortController();
    aborts.set(job.delivery.id, controller);
    const started = clock();
    let result;
    try {
      const req = buildRequest(job, { nowMs: started, userAgent });
      const res = await send(req, { timeoutMs, policy: opts.policy, signal: controller.signal });
      result = classifyResponse(res, clock() - started, clock());
    } catch (err) {
      // Aborted by stop(): leave the lease to expire (resent after restart; receivers dedupe on X-AWM-Delivery).
      if (controller.signal.aborted) return;
      result = classifyError(err, clock() - started);
    } finally {
      aborts.delete(job.delivery.id);
    }
    if (!running) return;
    try {
      webhooks.recordAttempt(job.delivery.id, result, clock());
    } catch (err) {
      onError(err);
    }
  }

  function launch(job: DeliveryJob): Promise<void> {
    const p = run(job)
      .catch(onError)
      .finally(() => {
        inFlight.delete(job.delivery.id);
        kick();
      });
    inFlight.set(job.delivery.id, p);
    return p;
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!running) return;
    let next: number | null = null;
    try {
      next = webhooks.nextWakeAt();
    } catch (err) {
      onError(err);
    }
    const wait = next === null ? DISPATCH_MAX_IDLE_MS : Math.min(DISPATCH_MAX_IDLE_MS, Math.max(0, next - clock()) + 5);
    timer = setTimeout(tick, wait);
    timer.unref?.();
  }

  function tick() {
    scheduled = false;
    if (!running) return;
    try {
      const nowMs = clock();
      if (nowMs - lastPrune >= PRUNE_INTERVAL_MS) {
        lastPrune = nowMs;
        webhooks.prune(nowMs);
      }
      webhooks.recoverExpiredLeases(nowMs);
      const free = concurrency - inFlight.size;
      if (free > 0) for (const job of webhooks.claimDue(nowMs, free, leaseMs)) launch(job);
    } catch (err) {
      onError(err);
    }
    // While everything is busy, completions call kick(); otherwise wait for the next due row.
    schedule();
  }

  function kick() {
    if (!running || scheduled) return;
    scheduled = true;
    setImmediate(tick);
  }

  return {
    start() {
      if (running) return;
      running = true;
      unsubscribe = bus.subscribe((e) => {
        if (e.type === 'activity.added' || e.type === 'webhook.changed') kick();
      });
      kick();
    },

    async stop() {
      if (!running) return;
      running = false;
      unsubscribe?.();
      if (timer) clearTimeout(timer);
      for (const c of aborts.values()) c.abort(new Error('dispatcher stopped'));
      await Promise.allSettled([...inFlight.values()]);
    },

    kick,

    async deliverNow(deliveryId) {
      if (running) {
        const existing = inFlight.get(deliveryId);
        let p = existing;
        if (!p) {
          const job = webhooks.claimById(deliveryId, clock(), leaseMs);
          if (job) p = launch(job);
        }
        if (p) {
          let t: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([p, new Promise<void>((resolve) => (t = setTimeout(resolve, timeoutMs + 1000)))]);
          if (t) clearTimeout(t);
        }
      }
      return webhooks.getDeliverySummary(deliveryId);
    },

    async idle() {
      while (inFlight.size > 0 || scheduled) {
        await Promise.allSettled([...inFlight.values()]);
        await new Promise((r) => setImmediate(r));
      }
    },
  };
}
