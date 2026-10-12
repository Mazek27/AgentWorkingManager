import { createBackoff, parseServerEvent } from './transport';
import type { LiveTransport, TransportHandlers } from './transport';

type EventSourceCtor = new (url: string) => EventSource;

export interface SseTransportOptions {
  url?: string;
  /** For tests; defaults to the global EventSource. */
  EventSourceImpl?: EventSourceCtor;
  random?: () => number;
}

/**
 * The SSE feed (`GET /api/events`, CONTRACT "SSE"): every event of every project, no replay, so a reconnect after
 * a successful connection asks for a full refetch (`onResync`).
 */
export function createSseTransport(handlers: TransportHandlers, options: SseTransportOptions = {}): LiveTransport {
  const url = options.url ?? '/api/events';
  const backoff = createBackoff(options.random);
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = true;
  let hasConnectedBefore = false;

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const open = () => {
    timer = null;
    if (stopped) return;
    handlers.onStatus('connecting');
    const Impl = options.EventSourceImpl ?? EventSource;
    const es = new Impl(url);
    source = es;

    es.onopen = () => {
      if (source !== es) return;
      backoff.reset();
      handlers.onStatus('open');
      if (hasConnectedBefore) handlers.onResync();
      hasConnectedBefore = true;
    };

    es.addEventListener('change', (msg) => {
      if (source !== es) return;
      const event = parseServerEvent((msg as MessageEvent<string>).data);
      if (event) handlers.onEvent(event);
    });

    es.onerror = () => {
      es.close();
      if (source !== es) return;
      source = null;
      handlers.onStatus('closed');
      timer = setTimeout(open, backoff.next());
    };
  };

  return {
    kind: 'sse',
    connect() {
      if (!stopped) return;
      stopped = false;
      open();
    },
    close() {
      stopped = true;
      clearTimer();
      const es = source;
      source = null;
      es?.close();
    },
    setSubscription() {
      // SSE has no filter.
    },
    retryNow() {
      if (stopped || source) return;
      clearTimer();
      backoff.reset();
      open();
    },
  };
}
