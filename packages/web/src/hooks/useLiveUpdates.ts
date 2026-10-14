import { createContext, createElement, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type { ServerEvent } from '@awm/shared';
import { createInvalidationBatcher } from '@/api/invalidate';
import { installAgentPatching } from '@/api/patchAgents';
import { fetchServerFeatures } from '@/api/queries/meta';
import { AUTHORIZED_EVENT, CREDENTIALS_CHANGED_EVENT, UNAUTHORIZED_EVENT } from '@/lib/agents/auth';
import { createLiveConnection, subscriptionFor } from '@/lib/live/connection';
import type { LiveConnection } from '@/lib/live/connection';
import { setReadChannel, setWsReadsFeature } from '@/lib/live/rpc';
import type { LiveStatus } from '@/lib/live/transport';
import { createWsTransport, wsUrlFor } from '@/lib/live/ws';
import { projectIdFromPath } from '@/lib/nav/nav';

export type { LiveStatus } from '@/lib/live/transport';

interface LiveValue {
  status: LiveStatus;
}

const LiveContext = createContext<LiveValue>({ status: 'connecting' });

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

/** Reads `/api/meta` `features.wsReads` (through the shared meta query): whether GET reads may ride the socket (CONTRACT "Reads over WebSocket"). */
function loadReadsFeature(qc: QueryClient, fresh: boolean): void {
  void fetchServerFeatures(qc, { fresh }).then((features) => {
    // unknown (null): reads stay on REST until the next login retries
    if (features) setWsReadsFeature(features.wsReads);
  });
}

/**
 * Keeps TanStack Query caches fresh from the live feed: the WebSocket (`/api/ws`, subscribed to the route's project
 * or '*'; CONTRACT "WebSocket").
 */
function useLiveUpdates(projectId: string | null): LiveValue {
  const qc = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>('connecting');
  const connection = useRef<LiveConnection | null>(null);
  const projectRef = useRef(projectId);
  projectRef.current = projectId;

  useEffect(() => {
    // Cache invalidation is coalesced (bulk imports send hundreds of events); listeners below are not.
    const batcher = createInvalidationBatcher(qc);
    // agent.changed refetches only the agent lists; their fresh agents are copied into rows / overview / workers.
    const stopPatching = installAgentPatching(qc);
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
      createWs: (h) => {
        const ws = createWsTransport(h, {
          url: wsUrlFor(window.location),
          onUnauthorized: () => window.dispatchEvent(new Event(UNAUTHORIZED_EVENT)),
        });
        // GET reads ride the same socket while it is open (CONTRACT "Reads over WebSocket").
        setReadChannel(ws);
        return ws;
      },
    });
    connection.current = conn;
    conn.setSubscription(subscriptionFor(projectRef.current));
    void conn.start();
    loadReadsFeature(qc, false);

    // After a login (TokenGate / #token= link) reconnect at once instead of waiting for the backoff.
    const onAuthorized = () => {
      conn.retryNow();
      loadReadsFeature(qc, true);
    };
    window.addEventListener(AUTHORIZED_EVENT, onAuthorized);
    // Login or logout changed the cookie the open socket carries: replace it synchronously, so no read rides the old one.
    // (A login fires this first; `onAuthorized` -> retryNow() then finds the new socket and does nothing: no double.)
    const onCredentialsChanged = () => conn.reconnect();
    window.addEventListener(CREDENTIALS_CHANGED_EVENT, onCredentialsChanged);

    return () => {
      window.removeEventListener(AUTHORIZED_EVENT, onAuthorized);
      window.removeEventListener(CREDENTIALS_CHANGED_EVENT, onCredentialsChanged);
      conn.close();
      setReadChannel(null);
      connection.current = null;
      batcher.dispose();
      stopPatching();
    };
  }, [qc]);

  useEffect(() => {
    connection.current?.setSubscription(subscriptionFor(projectId));
  }, [projectId]);

  return { status };
}

/** Must sit inside the router: the WebSocket subscription follows the route's project. */
export function LiveProvider({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const { status } = useLiveUpdates(projectIdFromPath(pathname));
  const value = useMemo(() => ({ status }), [status]);
  return createElement(LiveContext.Provider, { value }, children);
}

export function useLiveStatus(): LiveValue {
  return useContext(LiveContext);
}
