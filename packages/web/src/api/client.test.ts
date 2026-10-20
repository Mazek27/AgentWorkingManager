import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WsResponse } from '@/lib/live/ws';

const wsRead = vi.fn<(path: string) => Promise<WsResponse | null>>();
vi.mock('@/lib/live/rpc', () => ({ wsRead: (path: string) => wsRead(path) }));

const { apiFetch } = await import('./client');

const res = (status: number, body: unknown): WsResponse => ({ type: 'res', id: '1', status, body }) as WsResponse;

describe('apiFetch over the WebSocket', () => {
  beforeEach(() => wsRead.mockReset());

  it('keeps a JSON null answer as null (React Query rejects undefined data)', async () => {
    wsRead.mockResolvedValue(res(200, null));
    await expect(apiFetch('/api/projects/p1/digest-settings')).resolves.toBeNull();
  });

  it('maps a 204 (body null) to undefined, like REST', async () => {
    wsRead.mockResolvedValue(res(204, null));
    await expect(apiFetch('/api/x')).resolves.toBeUndefined();
  });

  it('returns the JSON body of a 200', async () => {
    wsRead.mockResolvedValue(res(200, { a: 1 }));
    await expect(apiFetch('/api/x')).resolves.toEqual({ a: 1 });
  });
});

describe('credential changes', () => {
  const events: string[] = [];
  beforeEach(() => {
    events.length = 0;
    const target = new EventTarget();
    target.addEventListener('awm:credentials-changed', (e) => events.push(e.type));
    vi.stubGlobal('window', { dispatchEvent: (e: Event) => target.dispatchEvent(e) });
  });
  afterEach(() => vi.unstubAllGlobals());

  const answer = (status: number) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(status === 204 ? null : '{"error":"x"}', { status })),
    );

  it('dispatches awm:credentials-changed after a 2xx POST / DELETE /api/auth', async () => {
    answer(204);
    await apiFetch('/api/auth', { method: 'POST', body: '{}' });
    await apiFetch('/api/auth', { method: 'DELETE' });
    expect(events).toEqual(['awm:credentials-changed', 'awm:credentials-changed']);
  });

  it('does not dispatch on failure, on other paths or on a GET', async () => {
    answer(500);
    await expect(apiFetch('/api/auth', { method: 'POST', body: '{}' })).rejects.toThrow();
    answer(204);
    await apiFetch('/api/tasks/t1', { method: 'DELETE' });
    await apiFetch('/api/auth/me', { method: 'POST' });
    expect(events).toEqual([]);
  });
});
