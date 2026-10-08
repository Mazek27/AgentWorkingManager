import type { TimelineLane } from '@awm/shared';

export type Win = { fromMs: number; toMs: number; nowMs: number };
/** Selected bar: lane key (agent id, `ui`) + session start, so a refetch that reorders lanes keeps it. */
export type ActiveSession = { lane: string; session: string; pinned: boolean };

export const laneKey = (lane: TimelineLane) => lane.agentId ?? 'ui';
