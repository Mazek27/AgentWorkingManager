import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { normalizeToolArgs } from './tools.js';

const shape = {
  taskId: z.string(),
  text: z.string().optional(),
  commits: z.array(z.string()).optional(),
  summary: z.object({ changed: z.string() }).optional(),
  title: z.string().optional(),
};

describe('normalizeToolArgs', () => {
  it('maps content, message and note to text when text is missing', () => {
    expect(normalizeToolArgs(shape, { taskId: 't', content: 'x' })).toEqual({ taskId: 't', text: 'x' });
    expect(normalizeToolArgs(shape, { taskId: 't', message: 'x' })).toEqual({ taskId: 't', text: 'x' });
    expect(normalizeToolArgs(shape, { taskId: 't', note: 'x' })).toEqual({ taskId: 't', text: 'x' });
  });

  it('keeps text and leaves aliases alone when text is given, the tool has no text or the alias is a field', () => {
    const both = { taskId: 't', text: 'a', content: 'b' };
    expect(normalizeToolArgs(shape, both)).toBe(both);
    const noText = { taskId: 't', content: 'b' };
    expect(normalizeToolArgs({ taskId: z.string() }, noText)).toBe(noText);
    const own = { taskId: 't', note: 'b' };
    expect(normalizeToolArgs({ ...shape, note: z.string().optional() }, own)).toBe(own);
  });

  it('parses JSON-string arrays and objects where the field takes the parsed value', () => {
    expect(normalizeToolArgs(shape, { taskId: 't', commits: '["abc1234"]' })).toEqual({
      taskId: 't',
      commits: ['abc1234'],
    });
    expect(normalizeToolArgs(shape, { taskId: 't', summary: '{"changed":"x"}' })).toEqual({
      taskId: 't',
      summary: { changed: 'x' },
    });
  });

  it('leaves strings alone that a string field accepts, that are no JSON or that the field rejects parsed', () => {
    const str = { taskId: 't', title: '["literal"]' };
    expect(normalizeToolArgs(shape, str)).toBe(str);
    const bad = { taskId: 't', commits: '[abc' };
    expect(normalizeToolArgs(shape, bad)).toBe(bad);
    const wrong = { taskId: 't', commits: '[1, 2]' };
    expect(normalizeToolArgs(shape, wrong)).toBe(wrong);
    const unknown = { taskId: 't', links: '["a"]' };
    expect(normalizeToolArgs(shape, unknown)).toBe(unknown);
  });

  it('passes through non-object args and a missing shape', () => {
    expect(normalizeToolArgs(undefined, { content: 'x' })).toEqual({ content: 'x' });
    expect(normalizeToolArgs(shape, undefined)).toBeUndefined();
  });
});
