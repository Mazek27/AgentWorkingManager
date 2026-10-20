import { defaultNotificationSettings } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { rowValue, sameSettings, setChannel, setInherit, setScope } from './grid';

const defaults = defaultNotificationSettings();

describe('notification grid helpers', () => {
  it('shows the entry, else the fallback, else the built-in default', () => {
    expect(rowValue('done')).toEqual({ channels: ['inApp'], scope: 'watched' });
    expect(rowValue('done', undefined, { channels: ['push'], scope: 'all' })).toEqual({
      channels: ['push'],
      scope: 'all',
    });
    expect(rowValue('done', { channels: [] }, { channels: ['push'] })).toEqual({ channels: [], scope: 'watched' });
    expect(rowValue('agentStale')).toEqual({ channels: [], scope: null });
  });

  it('toggles a channel and keeps the scope', () => {
    const cur = rowValue('blocked', defaults.kinds.blocked);
    const off = setChannel({ kinds: {} }, 'blocked', cur, 'push', false);
    expect(off.kinds.blocked).toEqual({ channels: ['inApp'], scope: 'watched' });
    const on = setChannel(off, 'blocked', rowValue('blocked', off.kinds.blocked), 'webhook', true);
    expect(on.kinds.blocked?.channels).toEqual(['inApp', 'webhook']);
  });

  it('writes no scope for project-level kinds', () => {
    const next = setChannel({ kinds: {} }, 'agentStale', rowValue('agentStale'), 'inApp', true);
    expect(next.kinds.agentStale).toEqual({ channels: ['inApp'] });
  });

  it('sets the scope', () => {
    const next = setScope({ kinds: {} }, 'done', rowValue('done'), 'all');
    expect(next.kinds.done).toEqual({ channels: ['inApp'], scope: 'all' });
  });

  it('inherit drops the entry; un-inheriting copies the shown value', () => {
    const override = { kinds: { done: { channels: ['push' as const], scope: 'all' as const } } };
    expect(setInherit(override, 'done', rowValue('done', override.kinds.done), true).kinds).toEqual({});
    const copied = setInherit(
      { kinds: {} },
      'done',
      rowValue('done', undefined, { channels: ['webhook'], scope: 'all' }),
      false,
    );
    expect(copied.kinds.done).toEqual({ channels: ['webhook'], scope: 'all' });
  });

  it('compares settings ignoring order', () => {
    expect(
      sameSettings(
        { kinds: { done: { channels: ['push', 'inApp'] } } },
        { kinds: { done: { channels: ['inApp', 'push'] } } },
      ),
    ).toBe(true);
    expect(sameSettings({ kinds: {} }, defaults)).toBe(false);
  });
});
