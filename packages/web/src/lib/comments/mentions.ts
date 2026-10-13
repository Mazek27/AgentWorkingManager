import type { Mentionable, MentionRef } from '@awm/shared';

/** A char that glues an `@` to the word before it (so `a@b.com` is no mention); same rule as `parseMentions`. */
const GLUE_BEFORE_RE = /[\p{L}\p{N}._-]/u;
/** A char that continues a name after a match (so `@bob` is not `@bobby`); same rule as `parseMentions`. */
const GLUE_AFTER_RE = /[\p{L}\p{N}_/-]/u;
/** Longest query still treated as a name being typed (names may hold spaces; a longer run is plain text). */
const QUERY_MAX = 60;

export interface ActiveMentionQuery {
  /** Index of the `@` in the text. */
  start: number;
  /** What was typed after the `@` up to the caret. */
  query: string;
}

/**
 * The `@mention` being typed at the caret, or null. Active when the text between an `@` and the caret has no newline
 * and the `@` sits at the start or after a char that does not glue (whitespace, most punctuation; not a letter,
 * digit, `.`, `_` or `-`, so e-mail addresses do not open the list).
 */
export function activeMentionQuery(text: string, caret: number): ActiveMentionQuery | null {
  if (caret < 1 || caret > text.length) return null;
  for (let i = caret - 1; i >= 0 && caret - i <= QUERY_MAX + 1; i--) {
    const ch = text[i]!;
    if (ch === '\n') return null;
    if (ch !== '@') continue;
    const before = i > 0 ? text[i - 1]! : '';
    if (before && GLUE_BEFORE_RE.test(before)) return null;
    return { start: i, query: text.slice(i + 1, caret) };
  }
  return null;
}

/**
 * Suggestions for `query`: case-insensitive; names starting with it first, then names containing it; users before
 * agents, then by name, within each group. At most `max`. An empty query lists everything (same ordering).
 */
export function filterMentionables(list: readonly Mentionable[], query: string, max = 8): Mentionable[] {
  const q = query.trim().toLowerCase();
  const ranked: { m: Mentionable; rank: number }[] = [];
  for (const m of list) {
    const name = m.name.toLowerCase();
    const idx = q ? name.indexOf(q) : 0;
    if (idx === -1) continue;
    ranked.push({ m, rank: idx === 0 ? 0 : 1 });
  }
  ranked.sort(
    (a, b) =>
      a.rank - b.rank ||
      (a.m.kind === b.m.kind ? 0 : a.m.kind === 'user' ? -1 : 1) ||
      a.m.name.localeCompare(b.m.name),
  );
  return ranked.slice(0, max).map((r) => r.m);
}

/** Replaces `text[start, caret)` (the `@query`) with `@name ` and returns the new text and the caret after it. */
export function insertMention(text: string, start: number, caret: number, name: string): { text: string; caret: number } {
  const inserted = `@${name} `;
  return { text: text.slice(0, start) + inserted + text.slice(caret), caret: start + inserted.length };
}

export interface MentionSpan {
  /** `[start, end)` of the `@name` in the body (the `@` included). */
  start: number;
  end: number;
  ref: MentionRef;
}

const blank = (m: string) => m.replace(/[^\n]/g, ' ');
const FENCED_RE = /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?\n {0,3}\1[`~]*[ \t]*(?=\n|$)|[\s\S]*$)/gm;
const INLINE_RE = /(`+)[\s\S]*?(?<!`)\1(?!`)/g;

/**
 * Ranges of `body` to highlight as mentions: every `@name` of one of `mentions` (longest name wins, case-insensitive),
 * with the same boundary rules as the server's `parseMentions`; code blocks and spans are skipped. In body order.
 */
export function mentionSpans(body: string, mentions: readonly MentionRef[]): MentionSpan[] {
  if (!mentions.length) return [];
  const text = body.replace(FENCED_RE, blank).replace(INLINE_RE, blank).toLowerCase();
  const named = mentions
    .map((ref) => ({ ref, lower: ref.name.trim().toLowerCase() }))
    .filter((c) => c.lower.length > 0)
    .sort((a, b) => b.lower.length - a.lower.length);
  const spans: MentionSpan[] = [];
  let at = text.indexOf('@');
  while (at !== -1) {
    let next = at + 1;
    const before = at > 0 ? text[at - 1]! : '';
    if (!before || !GLUE_BEFORE_RE.test(before)) {
      for (const c of named) {
        if (!text.startsWith(c.lower, at + 1)) continue;
        const end = at + 1 + c.lower.length;
        const after = text[end];
        if (after !== undefined && GLUE_AFTER_RE.test(after)) continue;
        spans.push({ start: at, end, ref: c.ref });
        next = end;
        break;
      }
    }
    at = text.indexOf('@', next);
  }
  return spans;
}
