import { describe, expect, it } from 'vitest';
import { PROJECT_NOTES_SHORT_MAX } from '@awm/shared';
import {
  editorName,
  isOwnMessage,
  messageRecipient,
  messageSender,
  notesMeta,
  recipientLabel,
  recipientOrder,
  shownCharsLine,
} from './notes';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const H = 3_600_000;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

describe('notesMeta', () => {
  it('reads "v7 · edited by main · 3h ago"', () => {
    expect(notesMeta({ version: 7, updatedByName: 'main', updatedAt: at(3 * H) }, NOW)).toBe('v7 · edited by main · 3h ago');
  });

  it('names the UI as the editor when updatedByName is null', () => {
    expect(notesMeta({ version: 2, updatedByName: null, updatedAt: at(40_000) }, NOW)).toBe('v2 · edited by you (UI) · 40s ago');
    expect(editorName({ updatedByName: null })).toBe('you (UI)');
    expect(editorName({ updatedByName: 'reviewer' })).toBe('reviewer');
  });

  it('is empty for notes that were never written', () => {
    expect(notesMeta({ version: 0, updatedByName: null, updatedAt: null }, NOW)).toBe('');
    expect(notesMeta({ version: 3, updatedByName: 'main', updatedAt: null }, NOW)).toBe('');
  });
});

describe('shownCharsLine', () => {
  it('counts the whole text when it fits the short form, against the shared constant', () => {
    expect(PROJECT_NOTES_SHORT_MAX).toBe(1500);
    expect(shownCharsLine('x'.repeat(612))).toBe('612 of the first 1,500 characters are shown to agents at registration');
  });

  it('counts only the shortened part of longer notes', () => {
    // No line break in the last third: hard cut at the limit.
    expect(shownCharsLine('a'.repeat(3000))).toBe('1,500 of the first 1,500 characters are shown to agents at registration');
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
