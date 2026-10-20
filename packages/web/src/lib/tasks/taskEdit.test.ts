import { describe, expect, it } from 'vitest';
import { buildTaskEditPatch, canSaveDraft, normalizeDraft, normalizeNotes } from './taskEdit';

describe('task edit helpers', () => {
  const base = { title: 'Title', description: 'Body' };

  it('returns null when nothing changed', () => {
    expect(buildTaskEditPatch(base, { title: 'Title', description: 'Body' })).toBeNull();
    expect(buildTaskEditPatch(base, { title: '  Title  ', description: 'Body\n\n' })).toBeNull();
    expect(buildTaskEditPatch({ title: 'T', description: null }, { title: 'T', description: '' })).toBeNull();
  });

  it('sends only the changed fields', () => {
    expect(buildTaskEditPatch(base, { title: 'New', description: 'Body' })).toEqual({ title: 'New' });
    expect(buildTaskEditPatch(base, { title: 'Title', description: 'Other' })).toEqual({ description: 'Other' });
    expect(buildTaskEditPatch(base, { title: 'New', description: 'Other' })).toEqual({
      title: 'New',
      description: 'Other',
    });
  });

  it('clears the description with null and trims the title', () => {
    expect(buildTaskEditPatch(base, { title: ' Title ', description: '  \n' })).toEqual({ description: null });
    expect(buildTaskEditPatch({ title: 'T', description: null }, { title: ' New ', description: 'x' })).toEqual({
      title: 'New',
      description: 'x',
    });
  });

  it('refuses a blank title', () => {
    expect(canSaveDraft({ title: '  ', description: 'x' })).toBe(false);
    expect(canSaveDraft({ title: 'a', description: '' })).toBe(true);
    expect(buildTaskEditPatch(base, { title: '   ', description: 'Other' })).toBeNull();
  });

  it('normalizes the draft', () => {
    expect(normalizeDraft({ title: ' a ', description: '  x \n\n' })).toEqual({ title: 'a', description: '  x' });
  });
});

describe('normalizeNotes', () => {
  it('drops trailing whitespace and turns blank notes into null', () => {
    expect(normalizeNotes('  a\nb  \n\n')).toBe('  a\nb');
    expect(normalizeNotes(' \n ')).toBeNull();
    expect(normalizeNotes('')).toBeNull();
  });
});
