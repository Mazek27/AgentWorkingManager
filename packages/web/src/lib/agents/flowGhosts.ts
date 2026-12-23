/**
 * Finished agents that leave the flow map stay in its layout as ghosts for the length of their fade. Pure: the map
 * steps a tracker on every render with the agents it would show now.
 */

/** A leaving node fades out over this long. */
export const FLOW_FADE_MS = 600;
/** How long a ghost stays in the layout: a little more than the fade, which starts with the first frame after. */
export const FLOW_GHOST_MS = FLOW_FADE_MS + 50;

export interface GhostTracker {
  /** Agents on the map at the last step, ghosts not included. */
  onMap: ReadonlySet<string>;
  /** Ghost id to the time it left. */
  ghosts: ReadonlyMap<string, number>;
}

export const EMPTY_GHOST_TRACKER: GhostTracker = { onMap: new Set(), ghosts: new Map() };

/** Only a removed (finished) agent becomes a ghost: one a filter hides leaves at once. Same input, same result. */
export function stepGhosts(
  prev: GhostTracker,
  onMap: ReadonlySet<string>,
  isRemoved: (id: string) => boolean,
  now: number,
): GhostTracker {
  const leftNow = (id: string) => !onMap.has(id) && isRemoved(id);
  const ghosts = new Map([...prev.ghosts].filter(([id, at]) => now - at < FLOW_GHOST_MS && leftNow(id)));
  for (const id of prev.onMap) if (leftNow(id)) ghosts.set(id, now);
  return { onMap, ghosts };
}
