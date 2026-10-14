import { WS_RPC_MAX_INFLIGHT } from '@awm/shared';
import type { WsReadChannel, WsResponse } from './ws';

/**
 * GET reads over the live WebSocket (CONTRACT "Reads over WebSocket"). `wsRead` answers a read over the socket when it
 * can and returns null when the caller must use REST instead: no open socket with `hello`, the server's `hello`
 * lacks `features.reads`, the browser is offline (the service worker's cache only answers `fetch`), the `awm.reads`
 * override says `'rest'`, too many reads in flight, a timeout, or the socket closed before the answer.
 */

/** `localStorage` key forcing the read path (`'ws'` or `'rest'`); anything else = automatic. */
export const READS_STORAGE_KEY = 'awm.reads';
/** A read without an answer for this long is retried over REST. */
export const WS_READ_TIMEOUT_MS = 10_000;
/** Consecutive timeouts after which the rest of the page session reads over REST. */
export const MAX_READ_TIMEOUTS = 3;

export type ReadsOverride = 'ws' | 'rest';

/** The forced read path from storage, or null (no override, unknown value, or storage unavailable). */
export function readReadsOverride(storage?: Pick<Storage, 'getItem'> | null): ReadsOverride | null {
  try {
    const s = storage === undefined ? globalThis.localStorage : storage;
    const value = s?.getItem(READS_STORAGE_KEY);
    return value === 'ws' || value === 'rest' ? value : null;
  } catch {
    return null;
  }
}

let channel: WsReadChannel | null = null;
let feature = false;
let timeouts = 0;
let inflight = 0;

/** The live WebSocket transport (null when the live feed is not a WebSocket). */
export function setReadChannel(next: WsReadChannel | null): void {
  channel = next;
}

/** The `hello` `features.reads` of the current socket. */
export function setWsReadsFeature(enabled: boolean): void {
  feature = enabled;
}

/** For tests. */
export function resetWsReads(): void {
  channel = null;
  feature = false;
  timeouts = 0;
  inflight = 0;
}

export interface WsReadOptions {
  signal?: AbortSignal | null;
  timeoutMs?: number;
  /** Defaults to `navigator.onLine` (true when unknown). */
  online?: boolean;
  /** Defaults to `readReadsOverride()`. */
  override?: ReadsOverride | null;
}

const abortError = () => new DOMException('The operation was aborted.', 'AbortError');

/** A `res` the server sends for reads it does not serve over the socket: the same read goes over REST. */
function isRefusal(res: WsResponse): boolean {
  return res.status === 406 || res.status === 501 || (res.status === 429 && res.headers?.['retry-after'] === undefined);
}

/**
 * Sends `GET path` over the socket. Resolves with the `res`, or null when the caller should use REST; rejects with an
 * AbortError when `signal` aborts.
 */
export async function wsRead(path: string, options: WsReadOptions = {}): Promise<WsResponse | null> {
  const override = options.override === undefined ? readReadsOverride() : options.override;
  if (override === 'rest' || (!feature && override !== 'ws')) return null;
  if (!path.startsWith('/api/')) return null;
  const online = options.online ?? (typeof navigator === 'undefined' || navigator.onLine !== false);
  if (!online || timeouts >= MAX_READ_TIMEOUTS || inflight >= WS_RPC_MAX_INFLIGHT) return null;
  const signal = options.signal ?? undefined;
  if (signal?.aborted) throw abortError();
  const handle = channel?.request(path);
  if (!handle) return null;

  inflight++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const outcome = await new Promise<WsResponse | 'timeout' | 'closed'>((resolve, reject) => {
      timer = setTimeout(() => resolve('timeout'), options.timeoutMs ?? WS_READ_TIMEOUT_MS);
      onAbort = () => reject(abortError());
      signal?.addEventListener('abort', onAbort, { once: true });
      handle.response.then(resolve, () => resolve('closed'));
    });
    if (outcome === 'timeout') {
      timeouts++;
      return null;
    }
    if (outcome === 'closed') return null;
    timeouts = 0;
    if (isRefusal(outcome)) return null;
    if (outcome.status === 200) cacheForOffline(path, outcome.body);
    return outcome;
  } finally {
    inflight--;
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    handle.cancel();
  }
}

/**
 * Offline decision: the service worker only sees `fetch`, so a read answered over the socket is handed to it
 * (`awm:cache-api`) to refresh its offline copy, as a network answer would. Offline reads go over REST and the worker
 * answers them from that cache.
 */
function cacheForOffline(path: string, body: unknown): void {
  try {
    const controller = typeof navigator === 'undefined' ? null : navigator.serviceWorker?.controller;
    controller?.postMessage({ type: 'awm:cache-api', url: path, body });
  } catch {
    // no service worker, or the body cannot be cloned: the cache just stays older
  }
}
