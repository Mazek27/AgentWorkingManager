import type { ClaimTaskResult, TaskWithCounts } from '@awm/shared';
import { describe, expect, it, vi } from 'vitest';
import { CliError } from '../cli/client.js';
import { candidateReason, claimNext, pickCandidates } from './pick.js';

let seq = 0;
function task(over: Partial<TaskWithCounts> & { id: string }): TaskWithCounts {
  seq += 1;
  return {
    title: over.id,
    status: 'todo',
    priority: 'p2',
    position: seq,
    createdAt: `2026-01-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
    assignedAgentId: null,
    assignedAgent: null,
    isReady: true,
    orphaned: false,
    archivedAt: null,
    deletedAt: null,
    ...over,
  } as TaskWithCounts;
}

describe('pickCandidates', () => {
  it('keeps ready todo / in_progress tasks that are unassigned, mine or orphaned', () => {
    const tasks = [
      task({ id: 'free' }),
      task({ id: 'mine', status: 'in_progress', assignedAgentId: 'me' }),
      task({ id: 'orphan', status: 'in_progress', assignedAgentId: 'dead', orphaned: true }),
      task({ id: 'held', status: 'in_progress', assignedAgentId: 'other' }),
      task({ id: 'notready', isReady: false }),
      task({ id: 'review', status: 'in_review', assignedAgentId: 'me' }),
      task({ id: 'blocked', status: 'blocked' }),
      task({ id: 'done', status: 'done' }),
      task({ id: 'archived', archivedAt: '2026-01-02T00:00:00.000Z' }),
    ];
    expect(pickCandidates(tasks, 'me').map((t) => t.id)).toEqual(['mine', 'free', 'orphan']);
  });

  it('orders mine first, then priority, then position', () => {
    const tasks = [
      task({ id: 'p2-early', priority: 'p2', position: 1 }),
      task({ id: 'p0', priority: 'p0', position: 9 }),
      task({ id: 'p2-late', priority: 'p2', position: 5 }),
      task({ id: 'mine-p3', priority: 'p3', position: 99, assignedAgentId: 'me', status: 'in_progress' }),
      task({ id: 'p1', priority: 'p1', position: 3 }),
    ];
    expect(pickCandidates(tasks, 'me').map((t) => t.id)).toEqual(['mine-p3', 'p0', 'p1', 'p2-early', 'p2-late']);
  });

  it('treats every id of the set as mine', () => {
    const tasks = [
      task({ id: 'a', assignedAgentId: 'slot1', status: 'in_progress' }),
      task({ id: 'b', assignedAgentId: 'slot2', status: 'in_progress' }),
    ];
    expect(pickCandidates(tasks, new Set(['slot1', 'slot2'])).map((t) => t.id)).toEqual(['a', 'b']);
    expect(candidateReason(tasks[1]!, new Set(['slot2']))).toBe('mine');
    expect(candidateReason(tasks[1]!, 'slot1')).toBeNull();
  });
});

describe('claimNext', () => {
  const conflict = (msg: string) => new CliError(msg, 1, 409);

  it('moves on after a 409 or 404 and returns the first claimed task', async () => {
    const claim = vi.fn(async (_agent: string, id: string) => {
      if (id === 'a') throw conflict('Task is held by x');
      if (id === 'b') throw new CliError('Task not found', 1, 404);
      return { id, title: id } as ClaimTaskResult;
    });
    const log = vi.fn();
    const res = await claimNext({ claim }, 'me', [task({ id: 'a' }), task({ id: 'b' }), task({ id: 'c' })], log);
    expect(res?.task.id).toBe('c');
    expect(res?.skipped.map((s) => s.taskId)).toEqual(['a', 'b']);
    expect(claim).toHaveBeenCalledTimes(3);
    expect(claim.mock.calls[0]).toEqual(['me', 'a']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Task is held by x'));
  });

  it('flags recover for an orphaned pick only', async () => {
    const claim = vi.fn(async (_a: string, id: string) => ({ id, title: id }) as ClaimTaskResult);
    const orphan = task({ id: 'o', assignedAgentId: 'stale', orphaned: true });
    expect((await claimNext({ claim }, 'me', [orphan]))?.recover).toBe(true);
    expect((await claimNext({ claim }, 'me', [task({ id: 'u' })]))?.recover).toBe(false);
    expect((await claimNext({ claim }, 'me', [task({ id: 'm', assignedAgentId: 'me' })]))?.recover).toBe(false);
  });

  it('returns null when nothing could be claimed', async () => {
    const claim = vi.fn(async () => {
      throw conflict('Agent worker-h-1 is paused');
    });
    expect(await claimNext({ claim }, 'me', [task({ id: 'a' })])).toBeNull();
    expect(await claimNext({ claim }, 'me', [])).toBeNull();
  });

  it('rethrows other errors', async () => {
    const claim = vi.fn(async () => {
      throw new CliError('AWM server not reachable', 2);
    });
    await expect(claimNext({ claim }, 'me', [task({ id: 'a' })])).rejects.toThrow('not reachable');
  });
});
