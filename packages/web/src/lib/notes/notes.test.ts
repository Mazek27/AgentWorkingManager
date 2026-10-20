import { PROJECT_NOTES_SHORT_MAX } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  editorName,
  isOwnMessage,
  messageRecipient,
  messageSender,
  notesMeta,
  notesRegisterCut,
  recipientLabel,
  recipientOrder,
  shownCharsLine,
} from './notes';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const H = 3_600_000;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

describe('notesMeta', () => {
  it('reads "v7" and "edited 3h ago by main"', () => {
    expect(notesMeta({ version: 7, updatedByName: 'main', updatedAt: at(3 * H) }, NOW)).toEqual({
      version: 'v7',
      edited: 'edited 3h ago by main',
    });
  });

  it('names the UI as the editor when updatedByName is null', () => {
    expect(notesMeta({ version: 2, updatedByName: null, updatedAt: at(40_000) }, NOW)).toEqual({
      version: 'v2',
      edited: 'edited 40s ago by you (UI)',
    });
    expect(editorName({ updatedByName: null })).toBe('you (UI)');
    expect(editorName({ updatedByName: 'reviewer' })).toBe('reviewer');
  });

  it('is null for notes that were never written', () => {
    expect(notesMeta({ version: 0, updatedByName: null, updatedAt: null }, NOW)).toBeNull();
    expect(notesMeta({ version: 3, updatedByName: 'main', updatedAt: null }, NOW)).toBeNull();
  });
});

describe('shownCharsLine', () => {
  it('counts the whole text when it fits the short form, against the shared constant', () => {
    expect(PROJECT_NOTES_SHORT_MAX).toBe(1500);
    expect(shownCharsLine('x'.repeat(612))).toBe(
      '612 of the first 1,500 characters are shown to agents at registration',
    );
  });

  it('counts only the shortened part of longer notes', () => {
    // No line break in the last third: hard cut at the limit.
    expect(shownCharsLine('a'.repeat(3000))).toBe(
      '1,500 of the first 1,500 characters are shown to agents at registration',
    );
    // A line break in the last third: the cut lands on it (trailing whitespace trimmed).
    const text = `${'b'.repeat(1400)}\n${'c'.repeat(1000)}`;
    expect(shownCharsLine(text)).toBe('1,400 of the first 1,500 characters are shown to agents at registration');
  });

  it('is empty without notes', () => {
    expect(shownCharsLine(null)).toBe('');
    expect(shownCharsLine('')).toBe('');
    expect(shownCharsLine(undefined)).toBe('');
  });
});

describe('message labels', () => {
  const fromAgent = { fromAgentId: 'a1', fromName: 'main', toAgentId: null, toName: null };
  const fromHuman = { fromAgentId: null, fromName: null, toAgentId: 'a2', toName: 'reviewer' };

  it('labels the human sender "You" and agents by name', () => {
    expect(messageSender(fromAgent)).toBe('main');
    expect(messageSender(fromHuman)).toBe('You');
    expect(messageSender({ fromAgentId: 'gone', fromName: null })).toBe('agent');
    expect(messageSender({ fromAgentId: null, fromName: 'Ola' })).toBe('Ola');
    expect(isOwnMessage(fromHuman)).toBe(true);
    expect(isOwnMessage(fromAgent)).toBe(false);
  });

  it('says "to everyone" for broadcasts and "to <agent>" for direct messages', () => {
    expect(messageRecipient(fromAgent)).toBe('to everyone');
    expect(messageRecipient(fromHuman)).toBe('to reviewer');
    expect(messageRecipient({ toAgentId: 'gone', toName: null })).toBe('to agent');
  });
});

describe('recipients', () => {
  const live = { id: 'l', name: 'main', lastSeenAt: at(5_000), staleAt: null };
  const idle = { id: 'i', name: 'reviewer', lastSeenAt: at(2 * H), staleAt: null };
  const stale = { id: 's', name: 'docs', lastSeenAt: at(2 * H), staleAt: at(H) };

  it('suffixes "(not live)" to idle and stale agents only', () => {
    expect(recipientLabel(live, NOW)).toBe('main');
    expect(recipientLabel(idle, NOW)).toBe('reviewer (not live)');
    expect(recipientLabel(stale, NOW)).toBe('docs (not live)');
  });

  it('orders live agents first and keeps the server order within each group', () => {
    expect(recipientOrder([idle, live, stale], NOW).map((a) => a.id)).toEqual(['l', 'i', 's']);
    expect(recipientOrder([], NOW)).toEqual([]);
  });
});

describe('shared register budget (notes + accepted decisions)', () => {
  // One decision line of 400 chars leaves 1,100 of the 1,500 for the notes.
  const lines = [`ADR-1 ${'d'.repeat(394)}`];

  it('notesRegisterCut uses what the decisions leave, like the server', () => {
    expect(notesRegisterCut('x'.repeat(1400), [])).toEqual({
      shown: 1400,
      budget: 1500,
      truncated: false,
      shared: false,
    });
    expect(notesRegisterCut('x'.repeat(1400), lines)).toEqual({
      shown: 1100,
      budget: 1100,
      truncated: true,
      shared: true,
    });
    expect(notesRegisterCut('x'.repeat(1000), lines)).toEqual({
      shown: 1000,
      budget: 1100,
      truncated: false,
      shared: true,
    });
    expect(notesRegisterCut('', lines)).toMatchObject({ shown: 0, truncated: false });
  });

  it('shownCharsLine names the shared budget only when decisions take part of it', () => {
    expect(shownCharsLine('x'.repeat(1400), lines)).toBe(
      '1,100 of the first 1,100 characters are shown to agents at registration (1,500 shared with the accepted decisions)',
    );
    expect(shownCharsLine('x'.repeat(612), [])).toBe(
      '612 of the first 1,500 characters are shown to agents at registration',
    );
  });
});
