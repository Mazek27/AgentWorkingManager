import { describe, expect, it } from 'vitest';
import { AddLinksInput, CommitMetaInputSchema, shaMatches, TaskDetailSchema } from './index.js';

const SHA = 'abcdef1234567890abcdef1234567890abcdef12';

describe('shaMatches', () => {
  it('matches equal SHAs and prefixes either way, case-insensitive', () => {
    expect(shaMatches(SHA, SHA)).toBe(true);
    expect(shaMatches('ABCDEF1', SHA)).toBe(true);
    expect(shaMatches(SHA, 'abcdef1')).toBe(true);
    expect(shaMatches('abcdef2', SHA)).toBe(false);
  });
});

describe('CommitMetaInputSchema', () => {
  it('trims the subject and accepts an offset timestamp', () => {
    const v = CommitMetaInputSchema.parse({
      sha: SHA,
      subject: '  feat: x  ',
      author: 'Ann',
      committedAt: '2026-10-14T10:00:00+02:00',
    });
    expect(v.subject).toBe('feat: x');
  });

  it('rejects an overlong subject and a non-ISO time', () => {
    expect(CommitMetaInputSchema.safeParse({ sha: SHA, subject: 'x'.repeat(301) }).success).toBe(false);
    expect(CommitMetaInputSchema.safeParse({ sha: SHA, committedAt: 'yesterday' }).success).toBe(false);
  });
});

describe('AddLinksInput.commitMeta', () => {
  it('accepts metadata for a SHA of the same call, also by prefix either way', () => {
    expect(AddLinksInput.safeParse({ commits: [SHA], commitMeta: [{ sha: SHA, subject: 's' }] }).success).toBe(true);
    expect(AddLinksInput.safeParse({ commits: ['abcdef1'], commitMeta: [{ sha: SHA.toUpperCase() }] }).success).toBe(
      true,
    );
    expect(AddLinksInput.safeParse({ commits: [SHA], commitMeta: [{ sha: 'abcdef1' }] }).success).toBe(true);
  });

  it('rejects metadata for a SHA not in commits', () => {
    const r = AddLinksInput.safeParse({ commits: [SHA], commitMeta: [{ sha: '1234567' }] });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['commitMeta']);
    expect(AddLinksInput.safeParse({ files: ['a.ts'], commitMeta: [{ sha: SHA }] }).success).toBe(false);
  });

  it('keeps .shape usable for the MCP tool schema', () => {
    expect(AddLinksInput.shape.commitMeta).toBeDefined();
  });
});

describe('TaskDetailSchema.commitMeta', () => {
  it('defaults to [] for a payload without it (older server)', () => {
    expect(TaskDetailSchema.shape.commitMeta.parse(undefined)).toEqual([]);
  });
});
