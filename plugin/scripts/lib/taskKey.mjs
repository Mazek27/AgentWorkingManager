// Task keys (`AWM-12`) in free text: branch names, PR titles. Dependency-free copy of `findTaskKeys` from
// @awm/shared; test/task-key.test.mjs pins TASK_KEY_IN_TEXT_SOURCE to the one in packages/shared/src/index.ts.

export const TASK_KEY_IN_TEXT_SOURCE = '(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})(?![A-Za-z0-9])';

/** Task keys mentioned in `text` (normalised to upper case), unique, in order of first appearance. */
export function findTaskKeys(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(new RegExp(TASK_KEY_IN_TEXT_SOURCE, 'g'))) {
    const key = `${m[1].toUpperCase()}-${Number(m[2])}`;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}
