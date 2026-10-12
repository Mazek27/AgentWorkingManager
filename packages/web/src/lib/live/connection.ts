import type { LiveSubscription, LiveTransport, TransportHandlers, TransportKind } from './transport';

/** `localStorage` key forcing a transport (`'ws'` or `'sse'`); anything else = automatic. */
export const TRANSPORT_STORAGE_KEY = 'awm.transport';
/** Consecutive sockets closed before `hello` after which the session falls back to SSE. */
export const MAX_FAILED_UPGRADES = 3;

/** The forced transport from storage, or null (no override, unknown value, or storage unavailable). */
export function readTransportOverride(storage?: Pick<Storage, 'getItem'> | null): TransportKind | null {
  try {
    const s = storage === undefined ? globalThis.localStorage : storage;
    const value = s?.getItem(TRANSPORT_STORAGE_KEY);
    return value === 'ws' || value === 'sse' ? value : null;
  } catch {
    return null;
  }
}

export interface TransportChoice {
  /** `localStorage['awm.transport']`. */
  override: TransportKind | null;
  /** `/api/meta` `features.ws` (false when unknown). */
  wsFeature: boolean;
  /** WebSocket failed to upgrade MAX_FAILED_UPGRADES times in this page session. */
  wsFailed: boolean;
  /** The browser has a WebSocket. */
  hasWebSocket: boolean;
}

/** WS when the server offers it and it has not failed this session; an override wins (WS still needs the API). */
export function chooseTransport(c: TransportChoice): TransportKind {
  if (c.override === 'sse') return 'sse';
  if (c.override === 'ws') return c.hasWebSocket ? 'ws' : 'sse';
  return c.wsFeature && !c.wsFailed && c.hasWebSocket ? 'ws' : 'sse';
}

/** The subscription for a page: its project, or every project on overview / global pages. */
export function subscriptionFor(projectId: string | null): LiveSubscription {
  return projectId ? [projectId] : '*';
}

/** Page-session flag: after MAX_FAILED_UPGRADES failed upgrades the rest of the session uses SSE. */
let sessionWsFailed = false;

/** For tests. */
export function resetSessionFallback(): void {
  sessionWsFailed = false;
}

export interface LiveConnectionOptions {
  handlers: TransportHandlers;
  /** `/api/meta` `features` (null = absent: an older server). A rejection is treated as "unknown". */
  loadFeatures(): Promise<{ ws: boolean } | null>;
  createWs(handlers: TransportHandlers, hooks: { onUpgradeFailed(consecutive: number): void }): LiveTransport;
  createSse(handlers: TransportHandlers): LiveTransport;
  readOverride?: () => TransportKind | null;
  hasWebSocket?: boolean;
  /** Called whenever the active transport changes. */
  onTransport?(kind: TransportKind): void;
}

export interface LiveConnection {
  start(): Promise<void>;
  setSubscription(projects: LiveSubscription): void;
  /** After a login: re-read the server features if they were unknown, else reconnect the transport at once. */
  retryNow(): void;
  close(): void;
  readonly transport: TransportKind | null;
}

/** Picks WS or SSE (meta feature, override, session fallback) and switches to SSE after repeated failed upgrades. */
export function createLiveConnection(options: LiveConnectionOptions): LiveConnection {
  let transport: LiveTransport | null = null;
  let subscription: LiveSubscription = '*';
  let disposed = false;
  let featuresUnknown = false;
  let starting: Promise<void> | null = null;

  const use = (kind: TransportKind) => {
    transport?.close();
    transport =
      kind === 'ws'
        ? options.createWs(options.handlers, {
            onUpgradeFailed: (consecutive) => {
              if (consecutive < MAX_FAILED_UPGRADES || options.readOverride?.() === 'ws') return;
              sessionWsFailed = true;
              use('sse');
            },
          })
        : options.createSse(options.handlers);
    transport.setSubscription(subscription);
    transport.connect();
    options.onTransport?.(kind);
  };

  const resolve = async () => {
    const override = options.readOverride?.() ?? null;
    let wsFeature = false;
    // An override or a known fallback does not need the server features.
    if (override === null && !sessionWsFailed) {
      try {
        wsFeature = (await options.loadFeatures())?.ws === true;
        featuresUnknown = false;
      } catch {
        featuresUnknown = true;
      }
    }
    if (disposed) return;
    use(
      chooseTransport({
        override,
        wsFeature,
        wsFailed: sessionWsFailed,
        hasWebSocket: options.hasWebSocket ?? typeof WebSocket !== 'undefined',
      }),
    );
  };

  const start = () => {
    starting ??= resolve().finally(() => {
      starting = null;
    });
    return starting;
  };

  return {
    start,
    setSubscription(projects) {
      subscription = projects;
      transport?.setSubscription(projects);
    },
    retryNow() {
      if (disposed) return;
      if (featuresUnknown) {
        void start();
        return;
      }
      transport?.retryNow();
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
