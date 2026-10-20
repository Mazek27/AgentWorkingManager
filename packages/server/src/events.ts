import type { ServerEvent } from '@awm/shared';
import { logger } from './log.js';

export type EventListener = (event: ServerEvent) => void;
export type EventOutbox = (event: ServerEvent) => void;

export interface SubscribeOptions {
  /** Also receive events relayed from other processes (`relay`). Default: local emits only. */
  relayed?: boolean;
}

/** In-process, synchronous fan-out of ServerEvents (feeds the WebSocket hub). */
export class EventBus {
  private readonly listeners = new Set<EventListener>();
  private readonly relayedListeners = new Set<EventListener>();
  private outbox: EventOutbox | null = null;

  /** Local emit: every listener, then the outbox (which records it for other processes). */
  emit(event: ServerEvent): void {
    this.deliver(this.listeners, event);
    this.deliver(this.relayedListeners, event);
    if (this.outbox) {
      try {
        this.outbox(event);
      } catch (err) {
        logger('server').warn('event outbox failed', { err });
      }
    }
  }

  /** Event that originated in another process: only `relayed` listeners see it, never the outbox. */
  relay(event: ServerEvent): void {
    this.deliver(this.relayedListeners, event);
  }

  /** Sink called after the listeners on every `emit`; `null` removes it. */
  setOutbox(sink: EventOutbox | null): void {
    this.outbox = sink;
  }

  subscribe(listener: EventListener, opts?: SubscribeOptions): () => void {
    const set = opts?.relayed ? this.relayedListeners : this.listeners;
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  get listenerCount(): number {
    return this.listeners.size + this.relayedListeners.size;
  }

  private deliver(set: Set<EventListener>, event: ServerEvent): void {
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch (err) {
        logger('server').error('event listener failed', { err });
      }
    }
  }
}
