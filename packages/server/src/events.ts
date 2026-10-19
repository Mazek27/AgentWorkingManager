import type { ServerEvent } from '@awm/shared';
import { logger } from './log.js';

export type EventListener = (event: ServerEvent) => void;

/** In-process, synchronous fan-out of ServerEvents (feeds the WebSocket hub). */
export class EventBus {
  private readonly listeners = new Set<EventListener>();

  emit(event: ServerEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        logger('server').error('event listener failed', { err });
      }
    }
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}
