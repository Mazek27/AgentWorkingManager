import { createContext, createElement, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ServerEventSchema } from '@awm/shared';
import type { ServerEvent } from '@awm/shared';
import { createInvalidationBatcher } from '@/api/invalidate';
import { AUTHORIZED_EVENT } from '@/lib/agents/auth';

export type LiveStatus = 'connecting' | 'open' | 'closed';

const LiveContext = createContext<{ status: LiveStatus }>({ status: 'connecting' });

/** Second consumer of parsed SSE events (desktop notifications); called for every event as it arrives (never batched). */
type LiveEventListener = (event: ServerEvent) => void;
const liveListeners = new Set<LiveEventListener>();

/** Subscribes to every parsed `change` event; returns the unsubscribe function. */
export function subscribeLiveEvents(listener: LiveEventListener): () => void {
  liveListeners.add(listener);
  return () => {
    liveListeners.delete(listener);
  };
}

const MIN_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;

/** Opens the SSE stream and keeps TanStack Query caches fresh. */
function useLiveUpdates(): LiveStatus {
  const qc = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>('connecting');

  useEffect(() => {
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let delay = MIN_DELAY_MS;
    let disposed = false;
    let hasConnectedBefore = false;
    // Cache invalidation is coalesced (bulk imports send hundreds of events); listeners below are not.
    const batcher = createInvalidationBatcher(qc);

    const connect = () => {
      if (disposed) return;
      setStatus('connecting');
      const es = new EventSource('/api/events');
      source = es;

      es.onopen = () => {
        if (disposed) return;
        delay = MIN_DELAY_MS;
        setStatus('open');
        // Events may have been missed while disconnected.
        if (hasConnectedBefore) {
          batcher.clear();
          void qc.invalidateQueries();
        }
        hasConnectedBefore = true;
      };

      es.addEventListener('change', (msg) => {
        try {
          const data: unknown = JSON.parse((msg as MessageEvent<string>).data);
          const parsed = ServerEventSchema.safeParse(data);
          if (!parsed.success) return;
          batcher.push(parsed.data);
          for (const listener of liveListeners) {
            try {
              listener(parsed.data);
            } catch {
              // a listener never breaks the stream
            }
          }
        } catch {
          // ignore malformed payloads
        }
      });

      es.onerror = () => {
        es.close();
        if (source === es) source = null;
        if (disposed) return;
        setStatus('closed');
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, MAX_DELAY_MS);
      };
    };

    // After a login (TokenGate / #token= link) reconnect at once instead of waiting for the backoff.
    const onAuthorized = () => {
      if (disposed || source) return;
      if (timer) clearTimeout(timer);
      timer = null;
      delay = MIN_DELAY_MS;
      connect();
    };
    window.addEventListener(AUTHORIZED_EVENT, onAuthorized);

    connect();

    return () => {
      disposed = true;
      batcher.dispose();
      window.removeEventListener(AUTHORIZED_EVENT, onAuthorized);
      if (timer) clearTimeout(timer);
      source?.close();
      source = null;
    };
  }, [qc]);

  return status;
}

export function LiveProvider({ children }: { children: ReactNode }) {
  const status = useLiveUpdates();
  const value = useMemo(() => ({ status }), [status]);
  return createElement(LiveContext.Provider, { value }, children);
}

export function useLiveStatus(): { status: LiveStatus } {
  return useContext(LiveContext);
}
