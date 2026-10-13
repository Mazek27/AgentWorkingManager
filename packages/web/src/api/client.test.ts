import { beforeEach, describe, expect, it, vi } from 'vitest';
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
