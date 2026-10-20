import { CREDENTIALS_CHANGED_EVENT, isCredentialChange, UNAUTHORIZED_EVENT } from '@/lib/agents/auth';
import { OFFLINE_HEADER, offlineStore } from '@/lib/browser/offline';
import { wsRead } from '@/lib/live/rpc';
import type { WsResponse } from '@/lib/live/ws';

export class ApiError extends Error {
  readonly status: number;
  readonly details: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

/** Fetches `path`; a network failure or a non-2xx answer throws ApiError (message from the JSON `{error}` body). */
async function request(path: string, init: RequestInit | undefined, accept: string): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('Accept', accept);

  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch (err) {
    // An aborted request (React Query cancelling on unmount) says nothing about the network.
    if (!(err instanceof Error && err.name === 'AbortError')) offlineStore.report({ kind: 'networkError' });
    throw new ApiError(0, err instanceof Error ? err.message : 'Network error');
  }
  // A copy the service worker served from its cache (offline), or a fresh answer that ends the offline state.
  offlineStore.report({ kind: 'response', header: res.headers.get(OFFLINE_HEADER) });

  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`.trim();
    let details: unknown;
    try {
      const body = (await res.json()) as { error?: unknown; details?: unknown };
      if (typeof body.error === 'string') message = body.error;
      details = body.details;
    } catch {
      // non-JSON error body; keep default message
    }
    // The server wants its API token: the TokenGate (App) takes over.
    if (res.status === 401 && typeof window !== 'undefined') window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new ApiError(res.status, message, details);
  }
  // Login / logout changed the cookie: the live socket must reconnect before it serves another read.
  if (typeof window !== 'undefined' && isCredentialChange(path, init?.method)) {
    window.dispatchEvent(new Event(CREDENTIALS_CHANGED_EVENT));
  }
  return res;
}

/** True for a plain GET (no body): the only requests that may go over the WebSocket. */
const isRead = (init: RequestInit | undefined) => (init?.method ?? 'GET').toUpperCase() === 'GET' && init?.body == null;

/** A read answered over the WebSocket, mapped like a REST answer (the body is already parsed JSON). */
function fromWs<T>(res: WsResponse): T {
  // A socket answer is a fresh one: it ends the offline state like a network response.
  offlineStore.report({ kind: 'response', header: null });
  // `body` is null both for a 204 and for a JSON `null` answer (e.g. no digest schedule): only the 204 is `undefined`,
  // as over REST (React Query rejects `undefined` query data).
  if (res.status >= 200 && res.status < 300) return (res.status === 204 ? undefined : res.body) as T;
  const body = (res.body ?? {}) as { error?: unknown; details?: unknown };
  const message = typeof body.error === 'string' ? body.error : String(res.status);
  if (res.status === 401 && typeof window !== 'undefined') window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  throw new ApiError(res.status, message, body.details);
}

/**
 * JSON request. A plain GET goes over the live WebSocket when it can (CONTRACT "Reads over WebSocket"), else, and for
 * every write, over `fetch`; both map errors the same way (ApiError, 401 -> `awm:unauthorized`).
 */
export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  if (isRead(init)) {
    let viaWs: WsResponse | null;
    try {
      viaWs = await wsRead(path, { signal: init?.signal ?? null });
    } catch (err) {
      throw new ApiError(0, err instanceof Error ? err.message : 'Aborted');
    }
    if (viaWs) return fromWs<T>(viaWs);
  }
  const res = await request(path, init, 'application/json');
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Like apiFetch, for text responses (e.g. `text/markdown`); errors are mapped the same way. */
export async function apiFetchText(path: string, init?: RequestInit): Promise<string> {
  const res = await request(path, init, 'text/markdown, text/plain, */*');
  return res.text();
}

export function jsonBody(value: unknown): RequestInit {
  return { body: JSON.stringify(value) };
}
