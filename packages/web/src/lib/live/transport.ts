import { ServerEventSchema } from '@awm/shared';
import type { ServerEvent } from '@awm/shared';

/** Connection state shown in the sidebar. */
export type LiveStatus = 'connecting' | 'open' | 'closed';

/** Which wire the live updates use (the WebSocket is the only one). */
export type TransportKind = 'ws';

/** Projects a WebSocket subscribes to: one project's id, or '*' (overview and global pages). */
export type LiveSubscription = string[] | '*';

/** Callbacks every transport feeds. */
export interface TransportHandlers {
  /** One parsed server event, as it arrives. */
  onEvent(event: ServerEvent): void;
  onStatus(status: LiveStatus): void;
  /** Events may have been missed (reconnect without replay, `resync`): refetch everything. */
  onResync(): void;
}

/** One live-update connection (WebSocket); reconnects on its own until `close()`. */
export interface LiveTransport {
  readonly kind: TransportKind;
  connect(): void;
  close(): void;
  /** Changes the project filter. */
  setSubscription(projects: LiveSubscription): void;
  /** After a login: reconnect at once when idle (waiting for a backoff or stopped by 4401). */
  retryNow(): void;
  /**
   * The credential changed (login / logout): close the current socket (1000, no backoff), fail pending reads and open
   * a new one at once with the resume cursor, whatever state the transport is in. No-op after `close()`.
   */
  reconnect(): void;
}

export const MIN_DELAY_MS = 1_000;
export const MAX_DELAY_MS = 30_000;
/** Jitter around each backoff step (+-20 %). */
export const BACKOFF_JITTER = 0.2;

/** Exponential reconnect backoff 1 s -> 30 s with +-20 % jitter. */
export function createBackoff(random: () => number = Math.random) {
  let base = MIN_DELAY_MS;
  return {
    next(): number {
      const delay = Math.round(base * (1 - BACKOFF_JITTER + 2 * BACKOFF_JITTER * random()));
      base = Math.min(base * 2, MAX_DELAY_MS);
      return delay;
    },
    reset(): void {
      base = MIN_DELAY_MS;
    },
  };
}

/** Parses the JSON data of a JSON message; null when it is not a valid ServerEvent. */
export function parseServerEvent(data: string): ServerEvent | null {
  try {
    const parsed = ServerEventSchema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
