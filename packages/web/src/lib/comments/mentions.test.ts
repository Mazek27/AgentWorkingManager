import { describe, expect, it } from 'vitest';
import type { Mentionable, MentionRef } from '@awm/shared';
import { commentsQuery, nextCommentsParam } from './comments';
import { activeMentionQuery, filterMentionables, insertMention, mentionSpans } from './mentions';

const m = (kind: 'user' | 'agent', id: string, name: string): Mentionable => ({ kind, id, name, detail: null });

describe('activeMentionQuery', () => {
  it('is active right after an @ at the start or after whitespace', () => {
    expect(activeMentionQuery('@', 1)).toEqual({ start: 0, query: '' });
    expect(activeMentionQuery('hi @bo', 6)).toEqual({ start: 3, query: 'bo' });
    expect(activeMentionQuery('a\n@x', 4)).toEqual({ start: 2, query: 'x' });
    expect(activeMentionQuery('(@bo', 4)).toEqual({ start: 1, query: 'bo' });
  });

  it('allows spaces in the query but not newlines', () => {
    expect(activeMentionQuery('@Ann Lee', 8)).toEqual({ start: 0, query: 'Ann Lee' });
    expect(activeMentionQuery('@Ann\nLee', 8)).toBeNull();
  });

  it('is inactive for e-mail addresses, no @, caret before the @ and a too long run', () => {
    expect(activeMentionQuery('a@b.com', 7)).toBeNull();
    expect(activeMentionQuery('hello', 5)).toBeNull();
    expect(activeMentionQuery('hi @bo', 2)).toBeNull();
    expect(activeMentionQuery('@' + 'x'.repeat(80), 81)).toBeNull();
  });

  it('uses the nearest @ before the caret', () => {
    expect(activeMentionQuery('@a @b', 5)).toEqual({ start: 3, query: 'b' });
  });
});

describe('filterMentionables', () => {
  const list = [m('agent', 'a1', 'Bob-bot'), m('user', 'u1', 'Rob'), m('user', 'u2', 'Bobby'), m('agent', 'a2', 'zed')];

  it('lists prefix matches before substring matches, users first on ties', () => {
    expect(filterMentionables(list, 'bob').map((x) => x.id)).toEqual(['u2', 'a1']);
  });

  it('is case-insensitive and drops non-matches', () => {
    expect(filterMentionables(list, 'ZE').map((x) => x.id)).toEqual(['a2']);
    expect(filterMentionables(list, 'nothing')).toEqual([]);
  });

  it('an empty query lists all (users first), capped by max', () => {
    expect(filterMentionables(list, '').map((x) => x.id)).toEqual(['u2', 'u1', 'a1', 'a2']);
    expect(filterMentionables(list, '', 2)).toHaveLength(2);
  });
});

describe('insertMention', () => {
  it('replaces the @query with @name and a space, caret after it', () => {
    expect(insertMention('hi @bo there', 3, 6, 'Bob')).toEqual({ text: 'hi @Bob  there', caret: 8 });
    expect(insertMention('@', 0, 1, 'Ann Lee')).toEqual({ text: '@Ann Lee ', caret: 9 });
  });
});

describe('mentionSpans', () => {
  const refs: MentionRef[] = [
    { kind: 'user', id: 'u1', name: 'Bob' },
    { kind: 'agent', id: 'a1', name: 'Bob Builder' },
    { kind: 'agent', id: 'a2', name: 'claude/sub-1' },
  ];

  it('finds ranges, longest name first, case-insensitive', () => {
    const body = 'cc @bob builder and @BOB.';
    const spans = mentionSpans(body, refs);
    expect(spans.map((s) => [body.slice(s.start, s.end), s.ref.id])).toEqual([
      ['@bob builder', 'a1'],
      ['@BOB', 'u1'],
    ]);
  });

  it('respects boundaries: no match inside a longer word or e-mail', () => {
    expect(mentionSpans('@Bobby a@Bob', refs)).toEqual([]);
    expect(mentionSpans('@claude/sub-1x', refs)).toEqual([]);
    expect(mentionSpans('@claude/sub-1!', refs)).toHaveLength(1);
  });

  it('skips code spans and fenced blocks, keeps offsets', () => {
    const body = 'a `@Bob` b\n```\n@Bob\n```\n@Bob';
    const spans = mentionSpans(body, refs);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.start).toBe(body.lastIndexOf('@Bob'));
  });

  it('no mentions, no spans', () => {
    expect(mentionSpans('@Bob', [])).toEqual([]);
  });
});

describe('comment paging', () => {
  const c = (id: string) => ({ id }) as never;

  it('builds the query string', () => {
    expect(commentsQuery({ limit: 50 })).toBe('?limit=50');
    expect(commentsQuery({ limit: 20, beforeId: 'x' })).toBe('?limit=20&beforeId=x');
  });

  it('continues from the oldest comment while pages are full, stops on a short page', () => {
    const full = { comments: [c('3'), c('2')], total: 9 };
    expect(nextCommentsParam([full], full, 2)).toEqual({ beforeId: '2', limit: 2 });
    const short = { comments: [c('1')], total: 9 };
    expect(nextCommentsParam([full, short], short, 2)).toBeUndefined();
    expect(nextCommentsParam([], undefined, 2)).toBeUndefined();
  });
});
