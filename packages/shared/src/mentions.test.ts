import { describe, expect, it } from 'vitest';
import { COMMENT_MENTIONS_MAX, COMMENT_UNRESOLVED_MAX, type MentionRef, parseMentions } from './index.js';

const karol: MentionRef = { kind: 'user', id: 'u1', name: 'Karol Lukaszuk' };
const karolShort: MentionRef = { kind: 'user', id: 'u2', name: 'Karol' };
const bob: MentionRef = { kind: 'user', id: 'u3', name: 'bob' };
const agent: MentionRef = { kind: 'agent', id: 'a1', name: 'claude-code-3f2a' };
const subAgent: MentionRef = { kind: 'agent', id: 'a2', name: 'claude-code-3f2a/sub-1' };
const bobAgent: MentionRef = { kind: 'agent', id: 'a3', name: 'Bob' };
const all = [karol, karolShort, bob, agent, subAgent];

const ids = (body: string, candidates: readonly MentionRef[] = all) =>
  parseMentions(body, candidates).mentions.map((m) => m.id);

describe('parseMentions', () => {
  it('finds a simple mention at the start, in the middle and before punctuation', () => {
    expect(ids('@bob please look')).toEqual(['u3']);
    expect(ids('hey @bob, look')).toEqual(['u3']);
    expect(ids('(@bob)')).toEqual(['u3']);
    expect(ids('thanks @bob.')).toEqual(['u3']);
    expect(ids('line one\n@bob')).toEqual(['u3']);
  });

  it('is case-insensitive and keeps the candidate as given', () => {
    expect(parseMentions('@BOB hi', all).mentions).toEqual([bob]);
  });

  it('takes the longest matching name (names with spaces)', () => {
    expect(ids('@Karol Lukaszuk, can you check?')).toEqual(['u1']);
    expect(ids('@Karol can you check?')).toEqual(['u2']);
    expect(ids('@karol lukaszuk')).toEqual(['u1']);
  });

  it('handles agent names with / and -', () => {
    expect(ids('ping @claude-code-3f2a/sub-1.')).toEqual(['a2']);
    expect(ids('ping @claude-code-3f2a.')).toEqual(['a1']);
    expect(ids('ping @claude-code-3f2a/sub-2')).toEqual([]);
  });

  it('does not match a name inside a longer word', () => {
    expect(ids('@bobby hi')).toEqual([]);
    expect(ids('@bob_x hi')).toEqual([]);
    expect(ids('@bob2 hi')).toEqual([]);
  });

  it('ignores email addresses and an @ glued to a word', () => {
    expect(ids('write to karol@bob.com or x.@bob')).toEqual([]);
    expect(parseMentions('mail a@b.com', all).unresolved).toEqual([]);
  });

  it('ignores inline code and fenced code blocks', () => {
    expect(ids('use `@bob` here')).toEqual([]);
    expect(ids('use ``x @bob ` y`` here')).toEqual([]);
    expect(ids('```\n@bob\n```\nand @Karol')).toEqual(['u2']);
    expect(ids('~~~ts\nconst a = "@bob";\n~~~\n')).toEqual([]);
    expect(ids('```\n@bob never closed')).toEqual([]);
    expect(ids('```@bob``` inline triple')).toEqual([]);
  });

  it('mentions a user and an agent with the same name', () => {
    expect(ids('@bob hi', [bob, bobAgent])).toEqual(['u3', 'a3']);
  });

  it('dedupes in order of appearance', () => {
    expect(ids('@bob @Karol @bob @karol')).toEqual(['u3', 'u2']);
  });

  it(`caps the mentions at ${COMMENT_MENTIONS_MAX}`, () => {
    const many: MentionRef[] = Array.from({ length: 30 }, (_, i) => ({ kind: 'user', id: `u${i}`, name: `user${i}x` }));
    const body = many.map((m) => `@${m.name}`).join(' ');
    const res = parseMentions(body, many).mentions;
    expect(res).toHaveLength(COMMENT_MENTIONS_MAX);
    expect(res[0]!.id).toBe('u0');
  });

  it('reports unresolved @tokens without trailing punctuation, deduped and capped', () => {
    expect(parseMentions('@nobody, @bob and @ghost. @nobody', all)).toEqual({
      mentions: [bob],
      unresolved: ['@nobody', '@ghost'],
    });
    expect(parseMentions('a lone @ sign', all).unresolved).toEqual([]);
    const body = Array.from({ length: 15 }, (_, i) => `@x${i}`).join(' ');
    expect(parseMentions(body, all).unresolved).toHaveLength(COMMENT_UNRESOLVED_MAX);
  });

  it('skips candidates with an empty name', () => {
    expect(ids('@ hi', [{ kind: 'user', id: 'e', name: '  ' }])).toEqual([]);
  });
});
