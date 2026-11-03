import { useCallback } from 'react';
import { useSearchParams } from 'react-router';
import { readViewPref, writeViewPref } from '@/lib/nav/viewPrefs';

/** The search params after setting `key` to `value`: removed when `value` is the default, else set. Pure. */
export function withSearchParam(
  params: URLSearchParams,
  key: string,
  value: string,
  defaultValue: string,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (value === defaultValue) next.delete(key);
  else next.set(key, value);
  return next;
}

/**
 * One URL search param as typed state (`?range=7d`, `?state=idle`, `?new=1`). `parse` maps the raw value (null when
 * absent) to a valid `T` (fall back to the default for anything unknown); setting the default removes the param.
 * Navigation replaces the history entry unless `replace: false`. Other params are kept.
 *
 * With `persist: '<scope>'` the choice is also remembered in this browser (`localStorage['awm.view.<scope>.<key>']`)
 * and used while the URL has no such param, so it is the default on the next visit; a param in the URL (a shared
 * link) still wins. Do not persist params that are deep-link targets (ids) rather than view settings.
 */
export function useSearchParamState<T extends string>(
  key: string,
  parse: (raw: string | null) => T,
  opts: { default: T; replace?: boolean; persist?: string },
): [T, (value: T) => void] {
  const [params, setParams] = useSearchParams();
  const { default: defaultValue, replace = true, persist } = opts;
  const fromUrl = params.get(key);
  const value = parse(fromUrl ?? (persist ? readViewPref(persist, key) : null));
  const set = useCallback(
    (v: T) => {
      // Written before the URL changes, and also for the default: a bare URL then reads back this very value.
      if (persist) writeViewPref(persist, key, v);
      setParams((prev) => withSearchParam(prev, key, v, defaultValue), { replace });
    },
    [setParams, key, defaultValue, replace, persist],
  );
  return [value, set];
}
