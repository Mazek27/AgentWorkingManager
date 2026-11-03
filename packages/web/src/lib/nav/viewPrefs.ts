/** The slice of `Storage` the view preferences need (so tests can pass a fake or a throwing one). */
export type ViewPrefStorage = Pick<Storage, 'getItem' | 'setItem'>;

const PREFIX = 'awm.view.';

/** Values kept in memory while storage is blocked (private mode, site data off), so a choice still lasts the session. */
const memory = new Map<string, string>();

/** `localStorage` key of one remembered view setting: `awm.view.<scope>.<param>` (`awm.view.agents.view`). */
export function viewPrefKey(scope: string, param: string): string {
  return `${PREFIX}${scope}.${param}`;
}

/** The raw value last chosen for `param` on `scope` in this browser; null when none (or storage failed and nothing is in memory). */
export function readViewPref(scope: string, param: string, storage?: ViewPrefStorage): string | null {
  const key = viewPrefKey(scope, param);
  try {
    const v = (storage ?? localStorage).getItem(key);
    if (v !== null) return v;
  } catch {
    // blocked storage: fall through to the in-memory copy
  }
  return memory.get(key) ?? null;
}

/** Remembers `value`; returns false when storage failed (the value is still kept in memory). */
export function writeViewPref(scope: string, param: string, value: string, storage?: ViewPrefStorage): boolean {
  const key = viewPrefKey(scope, param);
  memory.set(key, value);
  try {
    (storage ?? localStorage).setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Forgets the in-memory copies (tests). */
export function resetViewPrefMemory(): void {
  memory.clear();
}
