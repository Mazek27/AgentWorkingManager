import type { ServerSettings, ServerSettingsPatch } from '@awm/shared';
import { BOARD_EVENT_PROJECT_ID } from '@awm/shared';
import { inArray } from 'drizzle-orm';
import { serverSettings } from '../db/schema.js';
import { now } from '../util.js';
import type { ServiceContext } from './context.js';

export type ServerSettingsService = ReturnType<typeof createServerSettingsService>;

/**
 * Board-wide runtime settings (CONTRACT "Server config"). A stored row overrides the env / CLI default and is read on
 * every use, so a change (also one made through the other colour during a deploy) applies on the next sweep without a
 * restart. Board-wide: emits `settings.changed`, writes no activity row (activity is per project).
 */
export function createServerSettingsService(
  ctx: ServiceContext,
  defaults: { staleAfterMs: number; archiveAfterDays: number },
) {
  const { db } = ctx;
  const fallback: ServerSettings = {
    staleAfterMin: defaults.staleAfterMs / 60_000,
    archiveAfterDays: defaults.archiveAfterDays,
  };
  const keys = Object.keys(fallback) as (keyof ServerSettings)[];

  const get = (): ServerSettings => {
    const out = { ...fallback };
    for (const r of db.select().from(serverSettings).where(inArray(serverSettings.key, keys)).all()) {
      const v = JSON.parse(r.value);
      if (typeof v === 'number') out[r.key as keyof ServerSettings] = v;
    }
    return out;
  };

  return {
    get,
    /** Stale threshold in ms (`0` = off). */
    staleAfterMs: () => get().staleAfterMin * 60_000,
    archiveAfterDays: () => get().archiveAfterDays,
    update(patch: ServerSettingsPatch): ServerSettings {
      const entries = Object.entries(patch) as [string, number][];
      if (entries.length === 0) return get();
      return ctx.mutate(() => {
        const at = now();
        for (const [key, n] of entries) {
          db.insert(serverSettings)
            .values({ key, value: JSON.stringify(n), updatedAt: at })
            .onConflictDoUpdate({ target: serverSettings.key, set: { value: JSON.stringify(n), updatedAt: at } })
            .run();
        }
        ctx.emit({ type: 'settings.changed', projectId: BOARD_EVENT_PROJECT_ID });
        return get();
      });
    },
  };
}
