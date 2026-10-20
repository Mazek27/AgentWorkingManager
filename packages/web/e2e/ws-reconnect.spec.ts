import type { Page } from '@playwright/test';
import { createProject, createTask, expect, login, startServer, type TestServer, test } from './fixtures';

// Restarts its own server (not the worker-shared one), so the other spec files never see the outage.
let server: TestServer;
test.beforeAll(async () => {
  server = await startServer();
});
test.afterAll(async () => {
  await server?.dispose();
});

interface Frame {
  type?: string;
  instanceId?: string;
  path?: string;
}

/** The sidebar's live-updates row (LIVE_STATUS_UI: "Live updates" / "Connecting" / "Offline"). */
const liveStatus = (page: Page) => page.getByText(/^(Live updates|Connecting|Offline)$/);

const renameTask = (id: string, title: string) => server.api(`/api/tasks/${id}`, { method: 'PATCH', body: { title } });

/**
 * Every `/api/ws` socket of the page goes through a WebSocket route (a pass-through to the real server) that records the
 * frames both ways, and can refuse new sockets (`gate.open = false`) to hold the client off after the server is back.
 */
async function routeLiveSocket(page: Page) {
  const gate = { open: true, connected: 0, refused: 0 };
  const fromServer: Frame[] = [];
  const fromPage: Frame[] = [];
  const parse = (m: string | Buffer): Frame => {
    try {
      return JSON.parse(String(m)) as Frame;
    } catch {
      return {};
    }
  };
  await page.routeWebSocket(/\/api\/ws$/, (ws) => {
    if (!gate.open) {
      gate.refused++;
      // Any code but 1012 / 1001 (immediate reconnect) and 4401 (login): the client backs off as for a refused connect.
      void ws.close({ code: 4000, reason: 'held off by the test' });
      return;
    }
    gate.connected++;
    const upstream = ws.connectToServer();
    ws.onMessage((m) => {
      fromPage.push(parse(m));
      upstream.send(m);
    });
    upstream.onMessage((m) => {
      fromServer.push(parse(m));
      ws.send(m);
    });
  });
  return { gate, fromServer, fromPage };
}

test('the board reconnects after a server restart, refetches what changed while it was away, and is live again', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const project = await createProject(server, 'Reconnect Project');
  const task = await createTask(server, project.id, 'Before restart');
  const live = await routeLiveSocket(page);
  await login(page, server, `/projects/${project.id}`);

  const card = page.locator(`[data-task-id="${task.id}"]`);
  await expect(card).toContainText('Before restart');
  await expect(liveStatus(page)).toHaveText('Live updates');

  // 1. Live: a REST change shows up without a reload.
  await renameTask(task.id, 'Live before restart');
  await expect(card).toContainText('Live before restart');
  const hellos = () => live.fromServer.filter((f) => f.type === 'hello');
  const firstInstance = hellos().at(-1)!.instanceId;
  expect(firstInstance).toBeTruthy();

  // 2. Server down: the client loses its socket (1012 on shutdown, then refused reconnects) and says so.
  live.gate.open = false;
  await server.stop();
  await expect(liveStatus(page)).toHaveText(/^(Offline|Connecting)$/, { timeout: 10_000 });
  await expect(liveStatus(page)).toHaveText('Offline', { timeout: 10_000 });

  // 3. Server back (a new process = a new instanceId), but the client is still held off: this change reaches no socket.
  await server.restart();
  await renameTask(task.id, 'Changed while disconnected');
  expect(live.gate.refused).toBeGreaterThan(0);
  await expect(card).toContainText('Live before restart');

  // 4. Let it in: the backoff reconnects, the new hello (other instanceId) makes it resync = refetch everything.
  const helloCount = hellos().length;
  const sentBefore = live.fromPage.length;
  live.gate.open = true;
  await expect(liveStatus(page)).toHaveText('Live updates', { timeout: 25_000 });
  await expect.poll(() => hellos().length).toBeGreaterThan(helloCount);
  expect(hellos().at(-1)!.instanceId).not.toBe(firstInstance);
  await expect(card).toContainText('Changed while disconnected');
  // The refetch rides the new socket as GET reads (CONTRACT "Reads over WebSocket"), the project's tasks among them.
  const reads = () =>
    live.fromPage
      .slice(sentBefore)
      .filter((f) => f.type === 'req')
      .map((f) => f.path ?? '');
  await expect.poll(reads).toContainEqual(expect.stringContaining(`/api/projects/${project.id}/tasks`));

  // 5. The new socket is subscribed: a REST change after the reconnect is live again (an `event` frame, no reload).
  const eventsBefore = live.fromServer.filter((f) => f.type === 'event').length;
  await renameTask(task.id, 'Live after restart');
  await expect(card).toContainText('Live after restart');
  expect(live.fromServer.filter((f) => f.type === 'event').length).toBeGreaterThan(eventsBefore);
});
