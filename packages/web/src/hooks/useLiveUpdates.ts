import { createContext, createElement, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { MetaSchema } from '@awm/shared';
import type { ServerEvent } from '@awm/shared';
import { apiFetch } from '@/api/client';
import { createInvalidationBatcher } from '@/api/invalidate';
import { AUTHORIZED_EVENT, UNAUTHORIZED_EVENT } from '@/lib/agents/auth';
import { createLiveConnection, readTransportOverride, subscriptionFor } from '@/lib/live/connection';
import type { LiveConnection } from '@/lib/live/connection';
import { setReadChannel, setWsReadsFeature } from '@/lib/live/rpc';
import { createSseTransport } from '@/lib/live/sse';
import type { LiveStatus, TransportKind } from '@/lib/live/transport';
import { createWsTransport, wsUrlFor } from '@/lib/live/ws';
import { projectIdFromPath } from '@/lib/nav/nav';

export type { LiveStatus, TransportKind } from '@/lib/live/transport';

interface LiveValue {
  status: LiveStatus;
  /** The active wire (null until `/api/meta` answered). */
  transport: TransportKind | null;
}

const LiveContext = createContext<LiveValue>({ status: 'connecting', transport: null });

/** Second consumer of parsed live events (desktop notifications); called for every event as it arrives (never batched). */
type LiveEventListener = (event: ServerEvent) => void;
const liveListeners = new Set<LiveEventListener>();

/** Subscribes to every parsed live event; returns the unsubscribe function. */
export function subscribeLiveEvents(listener: LiveEventListener): () => void {
  liveListeners.add(listener);
  return () => {
    liveListeners.delete(listener);
  };
}

async function loadFeatures(): Promise<{ ws: boolean } | null> {
  const meta = MetaSchema.parse(await apiFetch<unknown>('/api/meta'));
  setWsReadsFeature(meta.features?.wsReads === true);
  return meta.features ?? null;
}

/**
 * Keeps TanStack Query caches fresh from the live feed: the WebSocket (`/api/ws`, subscribed to the route's project
 * or '*') when the server offers it, else the SSE stream (CONTRACT "WebSocket" / "SSE").
 */
function useLiveUpdates(projectId: string | null): LiveValue {
  const qc = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>('connecting');
  const [transport, setTransport] = useState<TransportKind | null>(null);
  const connection = useRef<LiveConnection | null>(null);
  const projectRef = useRef(projectId);
  projectRef.current = projectId;

  useEffect(() => {
    // Cache invalidation is coalesced (bulk imports send hundreds of events); listeners below are not.
    const batcher = createInvalidationBatcher(qc);
    const handlers = {
      onEvent(event: ServerEvent) {
        batcher.push(event);
        for (const listener of liveListeners) {
          try {
            listener(event);
          } catch {
            // a listener never breaks the stream
          }
        }
      },
      onStatus: setStatus,
      onResync() {
        // Events may have been missed while disconnected.
        batcher.clear();
        void qc.invalidateQueries();
      },
    };
    const conn = createLiveConnection({
      handlers,
      loadFeatures,
      createWs: (h, hooks) => {
        const ws = createWsTransport(h, {
          url: wsUrlFor(window.location),
          onUnauthorized: () => window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)),
          onUpgradeFailed: hooks.onUpgradeFailed,
        });
        // GET reads ride the same socket while it is open (CONTRACT "Reads over WebSocket").
        setReadChannel(ws);
        return ws;
      },
      createSse: (h) => createSseTransport(h),
      readOverride: () => readTransportOverride(),
      onTransport: setTransport,
    });
    connection.current = conn;
    conn.setSubscription(subscriptionFor(projectRef.current));
    void conn.start();

    // After a login (TokenGate / #token= link) reconnect at once instead of waiting for the backoff.
    const onAuthorized = () => conn.retryNow();
    window.addEventListener(AUTHORIZED_EVENT, onAuthorized);

    return () => {
      window.removeEventListener(AUTHORIZED_EVENT, onAuthorized);
      conn.close();
      setReadChannel(null);
      connection.current = null;
      batcher.dispose();
    };
  }, [qc]);

  useEffect(() => {
    connection.current?.setSubscription(subscriptionFor(projectId));
  }, [projectId]);

  return { status, transport };
}

/** Must sit inside the router: the WebSocket subscription follows the route's project. */
export function LiveProvider({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { status, transport } = useLiveUpdates(projectIdFromPath(pathname));
  const value = useMemo(() => ({ status, transport }), [status, transport]);
  return createElement(LiveContext.Provider, { value }, children);
}

export function useLiveStatus(): LiveValue {
  return useContext(LiveContext);
}
