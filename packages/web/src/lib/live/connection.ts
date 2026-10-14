import type { LiveSubscription, LiveTransport, TransportHandlers, TransportKind } from './transport';

/** The subscription for a page: its project, or every project on overview / global pages. */
export function subscriptionFor(projectId: string | null): LiveSubscription {
  return projectId ? [projectId] : '*';
}

export interface LiveConnectionOptions {
  handlers: TransportHandlers;
  createWs(handlers: TransportHandlers): LiveTransport;
}

export interface LiveConnection {
  start(): Promise<void>;
  setSubscription(projects: LiveSubscription): void;
  /** After a login: reconnect at once when idle (waiting for a backoff or stopped by 4401). */
  retryNow(): void;
  /** After a login or logout (the cookie changed): replace the socket at once, keeping the resume cursor. */
  reconnect(): void;
  close(): void;
  readonly transport: TransportKind | null;
}

/** The live feed: always the WebSocket (`/api/ws`); the transport reconnects on its own with backoff. */
export function createLiveConnection(options: LiveConnectionOptions): LiveConnection {
  let transport: LiveTransport | null = null;
  let subscription: LiveSubscription = '*';
  let disposed = false;

  return {
    async start() {
      if (disposed || transport) return;
      if (typeof WebSocket === 'undefined') {
        options.handlers.onStatus('closed');
        return;
      }
      transport = options.createWs(options.handlers);
      transport.setSubscription(subscription);
      transport.connect();
    },
    setSubscription(projects) {
      subscription = projects;
      transport?.setSubscription(projects);
    },
    retryNow() {
      if (!disposed) transport?.retryNow();
    },
    reconnect() {
      if (!disposed) transport?.reconnect();
    },
    close() {
      disposed = true;
      transport?.close();
      transport = null;
    },
    get transport() {
      return transport?.kind ?? null;
    },
  };
}
