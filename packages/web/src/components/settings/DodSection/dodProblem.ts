import { DOD_ITEM_TEXT_MAX, MAX_DOD_ITEMS } from '@awm/shared';

/** Client-side check of the edited list (the server validates the same rules and answers 400). */
export function dodProblem(items: string[]): string | null {
  if (items.length > MAX_DOD_ITEMS) return `At most ${MAX_DOD_ITEMS} items (you have ${items.length}).`;
  const long = items.find((t) => t.length > DOD_ITEM_TEXT_MAX);
  if (long) return `Items can be at most ${DOD_ITEM_TEXT_MAX} characters: "${long.slice(0, 40)}…"`;
  const seen = new Set<string>();
  for (const t of items) {
    const key = t.toLowerCase();
    if (seen.has(key)) return `Duplicate item: "${t}"`;
    seen.add(key);
  }
  return null;
}
