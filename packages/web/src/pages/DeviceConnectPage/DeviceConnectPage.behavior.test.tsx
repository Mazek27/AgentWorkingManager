import type { DeviceRequestState } from '@awm/shared';
import type { Query } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keys } from '@/api/keys';
import { DEVICE_POLL_MS } from '@/api/queries/devices';
import { renderStatic, testQueryClient } from '@/test/renderStatic';
import { DeviceConnectPage } from './DeviceConnectPage';

// Node-only tests (no jsdom): effects do not run in a static render, so `useEffect` runs synchronously.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  // biome-ignore lint/suspicious/noConfusingVoidType: matches React's EffectCallback return type
  useEffect: (effect: () => void | (() => void)) => void effect(),
}));

const RD = 'https://kamery.home/live?x=1';
const ROUTE = `/devices/connect?rd=${encodeURIComponent(RD)}`;

const assign = vi.fn();
const stubWindow = () => vi.stubGlobal('window', { location: { assign } });

afterEach(() => {
  assign.mockClear();
  vi.unstubAllGlobals();
});

type Interval = (q: Query<DeviceRequestState>) => number | false;

function render(state: DeviceRequestState) {
  stubWindow();
  const queryClient = testQueryClient([[keys.deviceRequest(), state]]);
  const html = renderStatic(<DeviceConnectPage />, { route: ROUTE, path: '/devices/connect', queryClient });
  const query = queryClient.getQueryCache().find({ queryKey: keys.deviceRequest() }) as Query<DeviceRequestState>;
  return { html, query };
}

describe('DeviceConnectPage behaviour', () => {
  it('pending: shows the waiting state, does not navigate and keeps polling', () => {
    const { html, query } = render({ status: 'pending', deviceId: 'd1', name: 'Phone' });
    expect(html).toContain('Waiting for approval');
    expect(assign).not.toHaveBeenCalled();
    expect((query.options as unknown as { refetchInterval: Interval }).refetchInterval(query)).toBe(DEVICE_POLL_MS);
  });

  it('the poll reads GET /api/devices/request (fetch mocked)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'pending', deviceId: 'd1', name: 'Phone' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { query } = render({ status: 'none' });
    const data = await (query.options.queryFn as () => Promise<DeviceRequestState>)();
    expect(data).toMatchObject({ status: 'pending', name: 'Phone' });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/devices/request');
  });

  it('approved: stops polling and navigates to /devices/connect?rd=... for the server to mint the code', () => {
    const { query } = render({ status: 'approved', connected: true, deviceId: 'd1' });
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(`/devices/connect?rd=${encodeURIComponent(RD)}`);
    expect((query.options as unknown as { refetchInterval: Interval }).refetchInterval(query)).toBe(false);
  });

  it('non-approved states never navigate', () => {
    for (const status of ['none', 'rejected', 'revoked'] as const) render({ status });
    expect(assign).not.toHaveBeenCalled();
  });
});
