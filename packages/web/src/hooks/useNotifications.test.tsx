import type { InAppNotification, ServerEvent } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Node-only tests (no jsdom): effects do not run in a static render, so `useEffect` is replaced by a synchronous
// runner and the hook's collaborators (me, api client, live event bus, Notification API) are stubbed.
const h = vi.hoisted(() => ({
  userId: null as string | null,
  rows: undefined as InAppNotification[] | undefined,
  feedCalls: [] as unknown[],
  cacheListeners: new Set<(ev: unknown) => void>(),
  listeners: new Set<(ev: unknown) => void>(),
  cleanups: [] as Array<() => void>,
  beep: undefined as unknown as Mock<() => void>,
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  // biome-ignore lint/suspicious/noConfusingVoidType: matches React's EffectCallback return type
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (typeof cleanup === 'function') h.cleanups.push(cleanup);
  },
}));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    getQueryData: (key: readonly unknown[]) =>
      key[0] === 'notifications' && key[1] === 'toasts' && h.rows ? { notifications: h.rows } : undefined,
    getQueryCache: () => ({
      subscribe: (l: (ev: unknown) => void) => {
        h.cacheListeners.add(l);
        return () => h.cacheListeners.delete(l);
      },
    }),
  }),
}));
vi.mock('@/api/queries/notifications', () => ({ useNotificationToastFeed: () => void h.feedCalls.push('toasts') }));
vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/api/queries/users', () => ({ useMe: () => ({ data: { user: h.userId ? { id: h.userId } : null } }) }));
vi.mock('@/lib/inbox/sound', () => ({ beep: () => h.beep() }));
vi.mock('./useLiveUpdates', () => ({
  subscribeLiveEvents: (l: (ev: unknown) => void) => {
    h.listeners.add(l);
    return () => h.listeners.delete(l);
  },
}));

const row = (id: string, over: Partial<InAppNotification> = {}): InAppNotification => ({
  id,
  projectId: 'p1',
  taskId: `t-${id}`,
  subtaskId: null,
  activityId: `a-${id}`,
  kind: 'done',
  reason: 'direct',
  title: `Title ${id}`,
  body: `Body ${id}`,
  url: `/p/p1/t/t-${id}`,
  actorName: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  readAt: null,
  ...over,
});

const shown: Array<{ title: string; body?: string; tag?: string }> = [];

function stubEnv(prefs: Record<string, unknown> = { enabled: true, onlyWhenHidden: false }) {
  shown.length = 0;
  class FakeNotification {
    static permission = 'granted';
    onclick: (() => void) | null = null;
    constructor(title: string, opts?: { body?: string; tag?: string }) {
      shown.push({ title, ...opts });
    }
    close() {}
  }
  vi.stubGlobal('Notification', FakeNotification);
  vi.stubGlobal('window', {
    isSecureContext: true,
    addEventListener: () => {},
    removeEventListener: () => {},
    focus: () => {},
  });
  vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify(prefs), setItem: () => {} });
}

/** Mounts the hook (fresh module state per call) as `userId`; `feed.rows` is what the toast feed query holds in the cache. */
async function mount(userId: string | null, feed: { rows: InAppNotification[] }) {
  vi.resetModules();
  h.userId = userId;
  h.rows = feed.rows;
  h.feedCalls.length = 0;
  const { useNotifier } = await import('./useNotifications');
  function Probe() {
    useNotifier();
    return null;
  }
  renderToStaticMarkup(<Probe />);
  const emit = async (ev: Partial<ServerEvent> & { type: string }) => {
    for (const l of [...h.listeners]) l(ev);
    // `notification.changed` refetches the toast feed query: its cache entry updates with the new rows.
    if (ev.type === 'notification.changed') {
      h.rows = feed.rows;
      for (const l of [...h.cacheListeners])
        l({ type: 'updated', action: { type: 'success' }, query: { queryKey: ['notifications', 'toasts'] } });
    }
    await vi.advanceTimersByTimeAsync(1000); // fetch chain + 500 ms coalescer
  };
  return emit;
}

beforeEach(() => {
  vi.useFakeTimers();
  h.listeners.clear();
  h.cacheListeners.clear();
  h.cleanups.length = 0;
  h.beep = vi.fn();
  stubEnv();
});

afterEach(() => {
  for (const c of h.cleanups) c();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useNotifier, signed in', () => {
  it('toasts each new unread row of a notification.changed event, never the backlog or repeats', async () => {
    const feed = { rows: [row('old')] };
    const emit = await mount('u1', feed);
    expect(h.feedCalls).toEqual(['toasts']); // reads the small toast page, not the 50-row unread feed
    expect(shown).toEqual([]); // the backlog at sign-in only seeds `seen`

    // newest first, as the server returns the feed; two different tasks so they are not merged
    feed.rows = [row('b'), row('a'), row('old')];
    await emit({ type: 'notification.changed', userId: 'u1' });
    expect(shown.map((s) => ({ title: s.title, body: s.body, tag: s.tag }))).toEqual([
      { title: 'Title a', body: 'Body a', tag: 'awm-a-a' },
      { title: 'Title b', body: 'Body b', tag: 'awm-a-b' },
    ]);

    // same rows again: nothing new
    await emit({ type: 'notification.changed', userId: 'u1' });
    expect(shown).toHaveLength(2);
  });

  it('does not toast rows that are already read', async () => {
    const feed = { rows: [] as InAppNotification[] };
    const emit = await mount('u1', feed);
    feed.rows = [row('r', { readAt: '2026-01-01T00:01:00.000Z' }), row('u')];
    await emit({ type: 'notification.changed', userId: 'u1' });
    expect(shown.map((s) => s.title)).toEqual(['Title u']);
  });

  it('ignores updates of other queries and other event types', async () => {
    const feed = { rows: [] as InAppNotification[] };
    const emit = await mount('u1', feed);
    h.rows = [row('x')];
    for (const l of [...h.cacheListeners])
      l({ type: 'updated', action: { type: 'success' }, query: { queryKey: ['notifications', 'settings'] } });
    await emit({ type: 'activity.added' });
    expect(shown).toEqual([]);
  });

  it('shows nothing while toasts are disabled', async () => {
    stubEnv({ enabled: false, onlyWhenHidden: false });
    const feed = { rows: [] as InAppNotification[] };
    const emit = await mount('u1', feed);
    feed.rows = [row('quiet')];
    await emit({ type: 'notification.changed', userId: 'u1' });
    expect(shown).toEqual([]);
  });

  it('respects onlyWhenHidden while the tab is focused, and beeps when sound is on', async () => {
    stubEnv({ enabled: true, onlyWhenHidden: true });
    let feed = { rows: [] as InAppNotification[] };
    let emit = await mount('u1', feed);
    feed.rows = [row('f')];
    await emit({ type: 'notification.changed', userId: 'u1' });
    expect(shown).toEqual([]);
    for (const c of h.cleanups.splice(0)) c();

    stubEnv({ enabled: true, onlyWhenHidden: false, sound: true });
    feed = { rows: [] };
    emit = await mount('u1', feed);
    feed.rows = [row('s')];
    await emit({ type: 'notification.changed', userId: 'u1' });
    expect(shown.map((s) => s.title)).toEqual(['Title s']);
    expect(h.beep).toHaveBeenCalledTimes(1);
  });

  it('stops listening after unmount', async () => {
    const feed = { rows: [] as InAppNotification[] };
    const emit = await mount('u1', feed);
    expect(h.cacheListeners.size).toBe(1);
    for (const c of h.cleanups.splice(0)) c();
    expect(h.listeners.size).toBe(0);
    expect(h.cacheListeners.size).toBe(0);
    feed.rows = [row('late')];
    await emit({ type: 'notification.changed', userId: 'u1' });
    expect(shown).toEqual([]);
  });
});

describe('useNotifier, anonymous', () => {
  it('does not watch the feed and ignores notification.changed', async () => {
    const feed = { rows: [row('x')] };
    const emit = await mount(null, feed);
    await emit({ type: 'notification.changed', userId: 'u1' });
    expect(h.cacheListeners.size).toBe(0);
    expect(shown).toEqual([]);
  });
});
