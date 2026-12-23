import { describe, expect, it } from 'vitest';
import {
  answeredOption,
  answerMayBeMoot,
  composeAnswer,
  latestNoteParagraph,
  latestNoteText,
  latestQuestionByTask,
  provisionalButtonLabel,
  questionsByAgent,
  questionsByTask,
  selectNext,
  sortQuestions,
} from './inbox';

const q = (
  id: string,
  createdAt: string,
  extra: Partial<{ taskId: string; askedByAgentId: string | null; answeredAt: string | null }> = {},
) => ({
  id,
  createdAt,
  taskId: 't1',
  askedByAgentId: 'a1' as string | null,
  answeredAt: null as string | null,
  ...extra,
});

describe('composeAnswer', () => {
  it('sends the option alone, the note alone, or both separated by a blank line', () => {
    expect(composeAnswer('Yes', '')).toBe('Yes');
    expect(composeAnswer(null, 'Use the cache')).toBe('Use the cache');
    expect(composeAnswer('Yes', 'but only for GET')).toBe('Yes\n\nbut only for GET');
  });

  it('trims both parts and is empty when nothing was given', () => {
    expect(composeAnswer('  Yes ', '\n note \n')).toBe('Yes\n\nnote');
    expect(composeAnswer(null, '   ')).toBe('');
    expect(composeAnswer(undefined, undefined)).toBe('');
    expect(composeAnswer('', 'x')).toBe('x');
  });
});

describe('sortQuestions', () => {
  it('orders newest first and does not mutate the input', () => {
    const list = [q('a', '2026-10-08T10:00:00Z'), q('b', '2026-10-08T12:00:00Z'), q('c', '2026-10-08T11:00:00Z')];
    expect(sortQuestions(list).map((x) => x.id)).toEqual(['b', 'c', 'a']);
    expect(list.map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });

  it('breaks ties by id and puts unparseable timestamps last', () => {
    const list = [q('b', '2026-10-08T10:00:00Z'), q('z', 'nope'), q('a', '2026-10-08T10:00:00Z')];
    expect(sortQuestions(list).map((x) => x.id)).toEqual(['a', 'b', 'z']);
  });

  it('can order the Answered tab by resolution time', () => {
    const list = [
      q('a', '2026-10-08T10:00:00Z', { answeredAt: '2026-10-08T13:00:00Z' }),
      q('b', '2026-10-08T12:00:00Z', { answeredAt: '2026-10-08T12:30:00Z' }),
    ];
    expect(sortQuestions(list, 'answeredAt').map((x) => x.id)).toEqual(['a', 'b']);
    expect(sortQuestions(list).map((x) => x.id)).toEqual(['b', 'a']);
  });
});

describe('latestNoteParagraph', () => {
  it('returns the last non-empty paragraph, trimmed', () => {
    const notes = 'First paragraph.\n\nSecond one\nstill second.\n\n\n   \n';
    expect(latestNoteParagraph(notes)).toBe('Second one\nstill second.');
  });

  it('handles CRLF, whitespace-only separators and single paragraphs', () => {
    expect(latestNoteParagraph('one\r\n\r\ntwo\r\n')).toBe('two');
    expect(latestNoteParagraph('one\n  \ntwo')).toBe('two');
    expect(latestNoteParagraph('  only  ')).toBe('only');
  });

  it('is empty for null, empty or blank notes', () => {
    expect(latestNoteParagraph(null)).toBe('');
    expect(latestNoteParagraph(undefined)).toBe('');
    expect(latestNoteParagraph('')).toBe('');
    expect(latestNoteParagraph('\n\n  \n')).toBe('');
  });
});

describe('latestNoteText', () => {
  const entry = (body: string) => ({ body });
  it('prefers the newest note entry over the legacy notes', () => {
    expect(latestNoteText({ noteEntries: [entry('old'), entry('  newest  ')], notes: 'legacy' })).toBe('newest');
  });
  it('falls back to the latest notes paragraph without (non-empty) entries', () => {
    expect(latestNoteText({ noteEntries: [], notes: 'a\n\nlegacy' })).toBe('legacy');
    expect(latestNoteText({ noteEntries: [entry('   ')], notes: 'legacy' })).toBe('legacy');
  });
  it('is empty with neither', () => {
    expect(latestNoteText({ noteEntries: [], notes: null })).toBe('');
  });
});

describe('selectNext', () => {
  const ids = ['a', 'b', 'c'];

  it('moves forward and backward with wrap-around', () => {
    expect(selectNext(ids, 'a')).toBe('b');
    expect(selectNext(ids, 'c')).toBe('a');
    expect(selectNext(ids, 'a', -1)).toBe('c');
    expect(selectNext(ids, 'b', -1)).toBe('a');
  });

  it('starts at the first (next) or last (previous) entry without a current one', () => {
    expect(selectNext(ids, null)).toBe('a');
    expect(selectNext(ids, undefined, -1)).toBe('c');
    expect(selectNext(ids, 'missing')).toBe('a');
    expect(selectNext(ids, 'missing', -1)).toBe('c');
  });

  it('accepts objects with an id, and is null for an empty list', () => {
    expect(selectNext([{ id: 'x' }, { id: 'y' }], 'x')).toBe('y');
    expect(selectNext([{ id: 'x' }], 'x')).toBe('x');
    expect(selectNext([], 'x')).toBeNull();
    expect(selectNext([], null)).toBeNull();
  });
});

describe('questionsByTask / questionsByAgent', () => {
  const list = [
    q('old', '2026-10-08T09:00:00Z', { taskId: 't1', askedByAgentId: 'a1' }),
    q('new', '2026-10-08T11:00:00Z', { taskId: 't1', askedByAgentId: 'a2' }),
    q('other', '2026-10-08T10:00:00Z', { taskId: 't2', askedByAgentId: 'a1' }),
    q('anon', '2026-10-08T12:00:00Z', { taskId: 't3', askedByAgentId: null }),
  ];

  it('groups by task with the newest question first and exposes the latest per task', () => {
    const byTask = questionsByTask(list);
    expect([...byTask.keys()]).toEqual(['t3', 't1', 't2']);
    expect(byTask.get('t1')?.map((x) => x.id)).toEqual(['new', 'old']);
    expect(latestQuestionByTask(list).get('t1')?.id).toBe('new');
    expect(latestQuestionByTask(list).get('t2')?.id).toBe('other');
    expect(latestQuestionByTask([]).size).toBe(0);
  });

  it('groups by asking agent, newest first, and drops questions without a known asker', () => {
    const byAgent = questionsByAgent(list);
    expect(byAgent.get('a1')?.map((x) => x.id)).toEqual(['other', 'old']);
    expect(byAgent.get('a2')?.map((x) => x.id)).toEqual(['new']);
    expect(byAgent.size).toBe(2);
  });
});

describe('answeredOption', () => {
  it('finds the option an answer was composed from', () => {
    const options = ['Skip', 'Create'];
    expect(answeredOption(options, 'Create')).toBe('Create');
    expect(answeredOption(options, composeAnswer('Skip', 'and tag them'))).toBe('Skip');
    expect(answeredOption(options, 'Skip them all')).toBeNull();
    expect(answeredOption(null, 'Skip')).toBeNull();
    expect(answeredOption(options, null)).toBeNull();
  });
});

describe('answerMayBeMoot', () => {
  it('is true only for a stale asker', () => {
    expect(answerMayBeMoot('stale')).toBe(true);
    expect(answerMayBeMoot('idle')).toBe(false);
    expect(answerMayBeMoot('live')).toBe(false);
    expect(answerMayBeMoot(null)).toBe(false);
  });
});

describe('provisionalButtonLabel', () => {
  it('Confirm for the recommended option with or without a note, else Overturn', () => {
    expect(provisionalButtonLabel('A', 'A')).toBe('Confirm');
    expect(provisionalButtonLabel('A', composeAnswer('A', 'note'))).toBe('Confirm');
    expect(provisionalButtonLabel('A', 'B')).toBe('Overturn');
    expect(provisionalButtonLabel('A', '')).toBe('Overturn');
  });
});
