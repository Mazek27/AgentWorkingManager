import type { ServerEvent } from '@awm/shared';

export type EventListener = (event: ServerEvent) => void;

/** In-process, synchronous fan-out of ServerEvents (feeds the WebSocket hub). */
export class EventBus {
  private readonly listeners = new Set<EventListener>();

  emit(event: ServerEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.error('[awm] event listener failed', err);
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
