import type { Scenario } from './scenario.js';
import { parity, useTarget } from './scenario.js';

const target = useTarget();

/** Registers an agent outside the transcript (the text of its answer carries the agent secret) and records the ids. */
async function boot(s: Scenario, project: string, name = 'agent-a') {
  const reg = await s.target.tool('register_agent', { name, project });
  const { agentId, projectId } = reg.structuredContent as { agentId: string; projectId: string };
  s.record(`registered ${name}`, { agentId, projectId });
  // Ids inside JSON strings (Definition of Done items) are only normalised once seen as a structured value.
  await s.rest('GET', `/api/projects/${projectId}`);
  return { agentId, projectId };
}

type Res = { isError?: boolean; rpcError?: unknown; structuredContent?: any };
const ok = async (p: Promise<Res>): Promise<any> => {
  const r = await p;
  if (r.isError || r.rpcError) throw new Error(`expected success: ${JSON.stringify(r)}`);
  return r.structuredContent;
};
const bad = async (p: Promise<Res>): Promise<void> => {
  const r = await p;
  if (!r.isError && !r.rpcError) throw new Error(`expected an error: ${JSON.stringify(r)}`);
};

parity(
  target,
  ['mcp:acquire_lease', 'mcp:renew_lease', 'mcp:release_lease'],
  'mcp leases: acquire, queue, renew, release',
  async (s) => {
    const { agentId } = await boot(s, 'Parity Leases Project');
    const b = await boot(s, 'Parity Leases Project', 'agent-b');
    const t = await ok(s.tool('create_task', { agentId, title: 'Lease host' }));
    await ok(
      s.tool('acquire_lease', { name: 'merge-deploy', agentId, ttlSeconds: 600, taskId: t.id, note: 'merging' }),
    );
    // Re-acquiring as the holder is idempotent.
    await ok(s.tool('acquire_lease', { name: 'merge-deploy', agentId }));
    // The other agent queues; wait: true with the shortest timeout answers not acquired.
    await ok(s.tool('acquire_lease', { name: 'merge-deploy', agentId: b.agentId }));
    await ok(s.tool('acquire_lease', { name: 'merge-deploy', agentId: b.agentId, wait: true, timeoutSec: 1 }));
    await ok(s.tool('renew_lease', { name: 'merge-deploy', agentId, ttlSeconds: 900 }));
    await bad(s.tool('renew_lease', { name: 'merge-deploy', agentId: b.agentId }));
    await bad(s.tool('renew_lease', { name: 'never-taken', agentId }));
    await ok(s.tool('release_lease', { name: 'merge-deploy', agentId }));
    // b is now first in the queue and holds it.
    await ok(s.tool('acquire_lease', { name: 'merge-deploy', agentId: b.agentId }));
    await ok(s.tool('release_lease', { name: 'merge-deploy', agentId: b.agentId }));
    // Idempotent: releasing again or an unknown lease is fine.
    await ok(s.tool('release_lease', { name: 'merge-deploy', agentId: b.agentId }));
    await ok(s.tool('release_lease', { name: 'never-taken', agentId }));
    // Errors.
    await bad(s.tool('acquire_lease', { name: 'Bad Name', agentId }));
    await bad(s.tool('acquire_lease', { name: 'ok-name', agentId, ttlSeconds: 5 }));
    await bad(s.tool('acquire_lease', { name: 'ok-name', agentId, ttlSeconds: 99999 }));
    await bad(s.tool('acquire_lease', { name: 'ok-name', agentId, timeoutSec: 500 }));
    await bad(s.tool('acquire_lease', { name: 'ok-name', agentId, taskId: 'doesnotexist1' }));
    await bad(s.tool('acquire_lease', { name: 'ok-name' }));
    await bad(s.tool('acquire_lease', { agentId }));
    await bad(s.tool('acquire_lease', { name: 'ok-name', agentId: 'doesnotexist1' }));
    await bad(s.tool('renew_lease', { name: 'merge-deploy', agentId, ttlSeconds: 5 }));
    await bad(s.tool('renew_lease', { agentId }));
    await bad(s.tool('release_lease', { name: 'merge-deploy' }));
    await bad(s.tool('release_lease', { name: 'Bad Name', agentId }));
  },
);

parity(
  target,
  ['mcp:reserve_number', 'mcp:list_reservations', 'mcp:release_reservation'],
  'mcp reservations: reserve numbers, list, release',
  async (s) => {
    const { agentId } = await boot(s, 'Parity Numbers Project');
    const t1 = await ok(s.tool('create_task', { agentId, title: 'Numbers one' }));
    const t2 = await ok(s.tool('create_task', { agentId, title: 'Numbers two' }));
    const r1 = await ok(
      s.tool('reserve_number', { counter: 'migration', taskId: t1.id, floor: '41', agentId, note: 'first' }),
    );
    // Same task again: same value while above the floor.
    await ok(s.tool('reserve_number', { counter: 'migration', taskId: t1.id, floor: '41', agentId }));
    // Another task gets the next one; the floor moves a stale reservation on.
    await ok(s.tool('reserve_number', { counter: 'migration', taskId: t2.id, floor: '41', agentId }));
    await ok(s.tool('reserve_number', { counter: 'migration', taskId: t1.id, floor: '50', agentId }));
    await ok(s.tool('reserve_number', { counter: 'migration', taskId: t2.id, agentId, count: 3 }));
    await ok(s.tool('reserve_number', { counter: 'protocol', taskId: t1.id, agentId, floor: '52' }));
    await ok(
      s.tool('reserve_number', { counter: 'plugin-version', taskId: t1.id, agentId, floor: '0.63.13', bump: 'minor' }),
    );
    await ok(
      s.tool('reserve_number', { counter: 'plugin-version', taskId: t2.id, agentId, floor: '0.63.13', bump: 'patch' }),
    );
    await ok(s.tool('list_reservations', { agentId }));
    await ok(s.tool('list_reservations', { agentId, counter: 'migration' }));
    const id = (r1.reservation?.id ?? r1.id) as string;
    await ok(s.tool('release_reservation', { reservationId: id, agentId }));
    await ok(s.tool('release_reservation', { reservationId: id, agentId }));
    await ok(s.tool('list_reservations', { agentId, counter: 'migration', includeReleased: true }));
    await ok(s.tool('list_reservations', { agentId, counter: 'nosuchcounter' }));
    // Errors.
    await bad(s.tool('reserve_number', { counter: 'Bad Counter', taskId: t1.id, agentId }));
    await bad(s.tool('reserve_number', { counter: 'migration', agentId }));
    await bad(s.tool('reserve_number', { counter: 'migration', taskId: t1.id }));
    await bad(s.tool('reserve_number', { taskId: t1.id, agentId }));
    await bad(s.tool('reserve_number', { counter: 'migration', taskId: 'doesnotexist1', agentId }));
    await bad(s.tool('reserve_number', { counter: 'migration', taskId: t1.id, agentId, count: 0 }));
    await bad(s.tool('reserve_number', { counter: 'migration', taskId: t1.id, agentId, floor: 'not a number' }));
    await bad(s.tool('reserve_number', { counter: 'migration', taskId: t1.id, agentId, bump: 'huge' }));
    await bad(s.tool('release_reservation', { reservationId: 'doesnotexist1', agentId }));
    await bad(s.tool('release_reservation', { agentId }));
    await bad(s.tool('list_reservations', { counter: 'Bad Counter', agentId }));
    await bad(s.tool('list_reservations', {}));
  },
);

parity(
  target,
  ['mcp:reserve_paths', 'mcp:release_paths'],
  'mcp path reservations: reserve, overlap warning, release',
  async (s) => {
    const { agentId } = await boot(s, 'Parity Paths Project');
    const b = await boot(s, 'Parity Paths Project', 'agent-b');
    const t1 = await ok(s.tool('create_task', { agentId, title: 'Paths one' }));
    const t2 = await ok(s.tool('create_task', { agentId: b.agentId, title: 'Paths two' }));
    await ok(s.tool('reserve_paths', { taskId: t1.id, agentId, paths: ['src/a.ts', 'src/lib/**'] }));
    // Overlap with another open task only warns (the holder needs a live assignee).
    await ok(s.tool('claim_task', { taskId: t1.id, agentId }));
    await ok(s.tool('reserve_paths', { taskId: t2.id, agentId: b.agentId, paths: ['src/lib/x.ts', 'docs/**'] }));
    await ok(s.tool('reserve_paths', { taskId: t2.id, agentId: b.agentId, paths: ['docs/**'] }));
    await bad(s.tool('reserve_paths', { taskId: t1.id, agentId }));
    await bad(s.tool('reserve_paths', { taskId: t1.id, agentId, paths: 'src/a.ts' }));
    await bad(s.tool('reserve_paths', { taskId: 'doesnotexist1', agentId, paths: ['x'] }));
    await bad(s.tool('reserve_paths', { taskId: t1.id, paths: ['x'] }));
    await ok(s.tool('release_paths', { taskId: t1.id, agentId, paths: ['src/a.ts'] }));
    await ok(s.tool('release_paths', { taskId: t1.id, agentId, paths: ['not/reserved.ts'] }));
    await ok(s.tool('release_paths', { taskId: t2.id, agentId: b.agentId }));
    await bad(s.tool('release_paths', { taskId: 'doesnotexist1', agentId }));
    await bad(s.tool('release_paths', { agentId }));
    await bad(s.tool('release_paths', { taskId: t1.id }));
    await ok(s.tool('get_task', { taskId: t1.id }));
  },
);
