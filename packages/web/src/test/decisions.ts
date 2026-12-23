import type { Decision } from '@awm/shared';

/** A decision (ADR) fixture of project `p1`: `d<number>`, "Title <number>", by the human, created 11:00 UTC. */
export const testDecision = (number: number, status: Decision['status'], over: Partial<Decision> = {}): Decision => ({
  id: `d${number}`,
  projectId: 'p1',
  number,
  title: `Title ${number}`,
  context: 'Why it matters',
  decision: 'What we do\nin two lines',
  consequences: null,
  status,
  supersedesId: null,
  supersedesNumber: null,
  supersededById: null,
  supersededByNumber: null,
  taskId: null,
  taskTitle: null,
  agentId: null,
  agentName: null,
  userId: null,
  userName: null,
  createdAt: '2026-10-09T11:00:00.000Z',
  updatedAt: '2026-10-09T11:00:00.000Z',
  decidedAt: null,
  votes: { for: 0, against: 0, mine: null },
  grant: null,
  ...over,
});
