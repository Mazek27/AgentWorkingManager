import { useCallback } from 'react';
import { useSearchParams } from 'react-router';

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
 */
export function useSearchParamState<T extends string>(
  key: string,
  parse: (raw: string | null) => T,
  opts: { default: T; replace?: boolean },
): [T, (value: T) => void] {
  const [params, setParams] = useSearchParams();
  const value = parse(params.get(key));
  const { default: defaultValue, replace = true } = opts;
  const set = useCallback(
    (v: T) => setParams((prev) => withSearchParam(prev, key, v, defaultValue), { replace }),
    [setParams, key, defaultValue, replace],
  );
  return [value, set];
}
