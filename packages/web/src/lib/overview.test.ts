import { describe, expect, it } from 'vitest';
import type { Overview } from '@awm/shared';
import { agentLine, overviewTileCounts } from './overview';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const MIN = 60_000;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (seenAgo: number, staleAt: string | null = null) => ({ lastSeenAt: at(seenAgo), staleAt });

describe('agentLine', () => {
  const task = { title: 'GitHub import: label mapping' };

  it('says the agent is waiting whenever it has an open question', () => {
    expect(agentLine(agent(5_000), task, true, NOW)).toBe('Waiting on your answer');
    expect(agentLine(agent(40 * MIN), task, 1, NOW)).toBe('Waiting on your answer');
    expect(agentLine(agent(40 * MIN), null, [{ id: 'q' }], NOW)).toBe('Waiting on your answer');
  });

  it('shows the task title for a live agent and the idle time for an idle one', () => {
    expect(agentLine(agent(5_000), task, false, NOW)).toBe('GitHub import: label mapping');
    expect(agentLine(agent(38 * MIN), task, 0, NOW)).toBe('Idle 38m · GitHub import: label mapping');
    expect(agentLine(agent(5_000), null, false, NOW)).toBe('');
    expect(agentLine(agent(3 * MIN), undefined, false, NOW)).toBe('Idle 3m');
  });

  it('marks a stale agent since its stale mark and never as waiting', () => {
    const stale = agent(3 * 24 * 60 * MIN, at(2 * 24 * 60 * MIN));
    expect(agentLine(stale, task, true, NOW)).toBe('Stale 2d 00h · GitHub import: label mapping');
    expect(agentLine(stale, null, false, NOW)).toBe('Stale 2d 00h');
  });
});

describe('overviewTileCounts', () => {
  const task = (status: 'todo' | 'in_progress' | 'blocked' | 'done', openQuestions: number) => ({ status, openQuestions });

  it('counts tasks by overview group and agents by live state', () => {
    const overview = {
      tasks: [
        task('in_progress', 2),
        task('blocked', 1),
        task('blocked', 0),
        task('in_progress', 0),
        task('in_progress', 0),
        task('todo', 0),
      ],
      agents: [agent(5_000), agent(30_000), agent(10 * MIN), agent(5_000, at(MIN))],
    } as unknown as Pick<Overview, 'tasks' | 'agents'>;
    expect(overviewTileCounts(overview, NOW)).toEqual({ needsInput: 2, blocked: 1, inProgress: 2, agentsLive: 2 });
  });

  it('is all zeros for an empty overview', () => {
    expect(overviewTileCounts({ tasks: [], agents: [] }, NOW)).toEqual({ needsInput: 0, blocked: 0, inProgress: 0, agentsLive: 0 });
  });
});
