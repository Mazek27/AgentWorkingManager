import type { Activity, ActivityHint, InAppNotification, ServerEvent } from '@awm/shared';
import {
  defaultNotificationSettings,
  effectiveNotificationSetting,
  kindAllowsChannel,
  NOTIFY_KIND_META,
  NOTIFY_RULES,
  NotificationSettingsSchema,
  notificationFromActivity,
  ProjectNotificationOverrideSchema,
  parseStoredNotificationSettings,
} from '@awm/shared';
import { describe, expect, it, vi } from 'vitest';
import type { NotificationSpec, PrefsStorage } from './notify';
import {
  BROWSER_NOTIFY_KINDS,
  classify,
  createCoalescer,
  DEFAULT_PREFS,
  loadPrefs,
  MERGED_ITEMS_MAX,
  mergeSpecs,
  NOTIFY_KINDS,
  NOTIFY_PREFS_KEY,
  notificationTag,
  notifySupport,
  parsePrefs,
  savePrefs,
  shouldShow,
  shouldShowRouted,
  specFromNotification,
  takeNewNotifications,
} from './notify';

const ev = (
  activity: Partial<ActivityHint> & Pick<ActivityHint, 'type'>,
  extra: Partial<ServerEvent> = {},
): ServerEvent => ({
  type: 'activity.added',
  projectId: 'p1',
  taskId: 't1',
  activity: { id: 'a1', agentName: 'claude', ...activity },
  ...extra,
});

describe('classify', () => {
  it('task -> blocked', () => {
    expect(
      classify(ev({ type: 'task.status_changed', from: 'in_progress', status: 'blocked', title: 'Fix login' })),
    ).toMatchObject({
      kind: 'blocked',
      title: 'Task blocked',
      body: 'Fix login\nby claude',
      tag: 'awm-a1',
      url: '/projects/p1/tasks/t1',
      groupKey: 'blocked|t1',
    });
  });

  it('subtask -> blocked shows task / subtask', () => {
    const spec = classify(
      ev(
        { type: 'subtask.status_changed', status: 'blocked', title: 'Fix login', subtaskTitle: 'Write test' },
        { subtaskId: 's1' },
      ),
    );
    expect(spec).toMatchObject({
      kind: 'blocked',
      title: 'Subtask blocked',
      body: 'Fix login / Write test\nby claude',
      item: 'Write test',
    });
  });

  it('task -> in_review is a "ready for review" notification, not for subtasks', () => {
    expect(classify(ev({ type: 'task.status_changed', status: 'in_review', title: 'T' }))).toMatchObject({
      kind: 'inReview',
      title: 'Ready for review',
      body: 'T\nby claude',
    });
    expect(
      classify(ev({ type: 'subtask.status_changed', status: 'in_review', title: 'T', subtaskTitle: 's' })),
    ).toBeNull();
  });

  it('task -> done, but never subtask -> done or other statuses', () => {
    expect(classify(ev({ type: 'task.status_changed', status: 'done', title: 'T' }))?.kind).toBe('done');
    expect(classify(ev({ type: 'subtask.status_changed', status: 'done', title: 'T', subtaskTitle: 's' }))).toBeNull();
    expect(classify(ev({ type: 'task.status_changed', status: 'in_progress', title: 'T' }))).toBeNull();
    expect(classify(ev({ type: 'task.status_changed', status: 'todo', title: 'T' }))).toBeNull();
  });

  it('question.asked -> needsInput with the question', () => {
    expect(classify(ev({ type: 'question.asked', title: 'T', question: 'Which DB?' }))).toMatchObject({
      kind: 'needsInput',
      title: 'Needs input',
      body: 'T: Which DB?\nasked by claude',
      item: 'Which DB?',
    });
  });

  it('agent.registered only when isNew; links to the project', () => {
    const fresh = classify(ev({ type: 'agent.registered', isNew: true }, { taskId: undefined }));
    expect(fresh).toMatchObject({
      kind: 'agentRegistered',
      body: 'claude joined',
      url: '/projects/p1',
      groupKey: 'agentRegistered|p1',
    });
    expect(classify(ev({ type: 'agent.registered', isNew: false }, { taskId: undefined }))).toBeNull();
    expect(classify(ev({ type: 'agent.registered' }, { taskId: undefined }))).toBeNull();
  });

  it('task.orphaned and agent.stale', () => {
    expect(classify(ev({ type: 'task.orphaned', title: 'Held' }))).toMatchObject({
      kind: 'orphaned',
      body: 'Held\nclaude went stale',
    });
    expect(classify(ev({ type: 'agent.stale' }, { taskId: undefined }))).toMatchObject({
      kind: 'agentStale',
      body: 'claude stopped responding',
    });
  });

  it('adds the project name when known', () => {
    expect(
      classify(ev({ type: 'task.status_changed', status: 'done', title: 'T' }), { projectName: 'AWM' })?.body,
    ).toBe('T\nby claude · AWM');
  });

  it('UI-originated changes (agentName null), events without a hint and other types give null', () => {
    expect(classify(ev({ type: 'task.status_changed', status: 'blocked', title: 'T', agentName: null }))).toBeNull();
    expect(classify({ type: 'activity.added', projectId: 'p1', taskId: 't1' })).toBeNull();
    expect(classify({ type: 'task.changed', projectId: 'p1', taskId: 't1' })).toBeNull();
    expect(classify(ev({ type: 'note.added' }))).toBeNull();
  });

  it('router-only statusChanged (task -> todo / in_progress) is never classified on the browser path', () => {
    expect(classify(ev({ type: 'task.status_changed', from: 'todo', status: 'in_progress', title: 'T' }))).toBeNull();
    expect(classify(ev({ type: 'task.status_changed', from: 'blocked', status: 'todo', title: 'T' }))).toBeNull();
    expect(BROWSER_NOTIFY_KINDS).not.toContain('statusChanged');
    expect(BROWSER_NOTIFY_KINDS).not.toContain('due');
    expect(BROWSER_NOTIFY_KINDS).toEqual(
      NOTIFY_KINDS.filter((k) => k !== 'statusChanged' && k !== 'mentioned' && k !== 'due' && k !== 'projectDigest'),
    );
  });

  it('the projectDigest pseudo-kind has no rule: never classified, router only, email only', () => {
    expect(BROWSER_NOTIFY_KINDS).not.toContain('projectDigest');
    expect(NOTIFY_RULES.some((r) => r.kind === 'projectDigest')).toBe(false);
    expect(NOTIFY_KIND_META.projectDigest).toMatchObject({
      taskScoped: false,
      defaultChannels: [],
      allowedChannels: ['email'],
    });
    expect(kindAllowsChannel('projectDigest', 'email')).toBe(true);
    expect(kindAllowsChannel('projectDigest', 'inApp')).toBe(false);
    expect(kindAllowsChannel('done', 'email')).toBe(true);
    expect(
      effectiveNotificationSetting('projectDigest', { kinds: { projectDigest: { channels: ['push', 'email'] } } })
        .channels,
    ).toEqual(['email']);
    expect(NotificationSettingsSchema.safeParse({ kinds: { projectDigest: { channels: ['inApp'] } } }).success).toBe(
      false,
    );
    expect(NotificationSettingsSchema.safeParse({ kinds: { projectDigest: { channels: ['email'] } } }).success).toBe(
      true,
    );
  });
});

describe('notificationFromActivity (router path)', () => {
  const row = (over: Partial<Activity> & Pick<Activity, 'type'>): Activity => ({
    id: 'a1',
    projectId: 'p1',
    taskId: 't1',
    subtaskId: null,
    agentId: 'ag',
    agentName: 'claude',
    userId: null,
    userName: null,
    payload: {},
    createdAt: '2026-10-13T00:00:00.000Z',
    ...over,
  });

  it('matches classify for the existing kinds (same text, tag and url)', () => {
    const draft = notificationFromActivity(
      row({ type: 'task.status_changed', payload: { from: 'in_progress', to: 'blocked' } }),
      {
        taskTitle: 'Fix login',
        projectName: 'AWM',
      },
    );
    const spec = classify(
      ev({ type: 'task.status_changed', from: 'in_progress', status: 'blocked', title: 'Fix login' }),
      { projectName: 'AWM' },
    );
    expect(draft).toEqual({
      kind: 'blocked',
      title: spec?.title,
      body: spec?.body,
      tag: spec?.tag,
      url: spec?.url,
      status: 'blocked',
    });
  });

  it('includes router-only statusChanged and UI changes (actor = the user, else none)', () => {
    expect(
      notificationFromActivity(
        row({
          type: 'task.status_changed',
          agentId: null,
          agentName: null,
          userId: 'u1',
          userName: 'Karol',
          payload: { from: 'todo', to: 'in_progress' },
        }),
        { taskTitle: 'T' },
      ),
    ).toEqual({
      kind: 'statusChanged',
      title: 'Status changed',
      body: 'T -> In progress\nby Karol',
      tag: 'awm-a1',
      url: '/projects/p1/tasks/t1',
      status: 'in_progress',
    });
    expect(
      notificationFromActivity(
        row({ type: 'task.status_changed', agentId: null, agentName: null, payload: { to: 'done' } }),
        { taskTitle: 'T' },
      )?.body,
    ).toBe('T');
    expect(
      notificationFromActivity(row({ type: 'subtask.status_changed', payload: { to: 'in_progress' } })),
    ).toBeNull();
  });

  it('question.asked to a user carries directUserIds; agent.registered needs isNew; other rows give null', () => {
    const asked = notificationFromActivity(
      row({ type: 'question.asked', payload: { question: 'Which DB?', toUserId: 'u2' } }),
      { taskTitle: 'T' },
    );
    expect(asked).toMatchObject({ kind: 'needsInput', body: 'T: Which DB?\nasked by claude', directUserIds: ['u2'] });
    expect(notificationFromActivity(row({ type: 'question.asked', payload: { question: 'Q' } }))).not.toHaveProperty(
      'directUserIds',
    );
    expect(notificationFromActivity(row({ type: 'agent.registered', taskId: null }), { isNew: false })).toBeNull();
    expect(notificationFromActivity(row({ type: 'agent.registered', taskId: null }), { isNew: true })).toMatchObject({
      kind: 'agentRegistered',
      body: 'claude joined',
      url: '/projects/p1',
    });
    expect(notificationFromActivity(row({ type: 'note.added' }))).toBeNull();
  });
});

describe('notification settings', () => {
  it('effectiveNotificationSetting: override entry > global entry > default, per kind; muted from the override', () => {
    expect(effectiveNotificationSetting('blocked')).toEqual({
      channels: ['inApp', 'push'],
      scope: 'watched',
      muted: false,
    });
    const global = {
      kinds: { blocked: { channels: ['webhook' as const], scope: 'all' as const }, done: { channels: [] } },
    };
    expect(effectiveNotificationSetting('blocked', global)).toEqual({
      channels: ['webhook'],
      scope: 'all',
      muted: false,
    });
    // An entry without scope falls back to the default scope, not to the global entry's.
    expect(effectiveNotificationSetting('done', global)).toEqual({ channels: [], scope: 'watched', muted: false });
    const override = { kinds: { blocked: { channels: ['inApp' as const] } }, muted: true };
    expect(effectiveNotificationSetting('blocked', global, override)).toEqual({
      channels: ['inApp'],
      scope: 'watched',
      muted: true,
    });
    // A kind the override leaves out keeps the global entry.
    expect(effectiveNotificationSetting('done', global, override)).toMatchObject({ channels: [], muted: true });
    // Project-level kinds always resolve to scope all.
    expect(
      effectiveNotificationSetting('agentStale', { kinds: { agentStale: { channels: ['inApp'], scope: 'watched' } } }),
    ).toEqual({
      channels: ['inApp'],
      scope: 'all',
      muted: false,
    });
  });

  it('every kind has meta; defaults document lists every kind', () => {
    expect(Object.keys(NOTIFY_KIND_META).sort()).toEqual([...NOTIFY_KINDS].sort());
    const defaults = defaultNotificationSettings();
    expect(Object.keys(defaults.kinds).sort()).toEqual([...NOTIFY_KINDS].sort());
    expect(defaults.kinds.agentRegistered).toEqual({ channels: [] });
    expect(NotificationSettingsSchema.parse(defaults)).toEqual(defaults);
  });

  it('parseStoredNotificationSettings is lenient: drops unknown kinds / channels / scopes, never throws', () => {
    expect(parseStoredNotificationSettings('{nope')).toEqual({ kinds: {}, muted: false });
    expect(parseStoredNotificationSettings(null)).toEqual({ kinds: {}, muted: false });
    const stored = JSON.stringify({
      kinds: {
        blocked: { channels: ['push', 'sms', 'push'], scope: 'everything' },
        bogusKind: { channels: ['inApp'] },
        projectDigest: { channels: ['inApp', 'email'] },
        done: 'x',
        inReview: { channels: ['inApp'], scope: 'all' },
      },
      muted: true,
    });
    expect(parseStoredNotificationSettings(stored)).toEqual({
      kinds: {
        blocked: { channels: ['push'] },
        projectDigest: { channels: ['email'] },
        inReview: { channels: ['inApp'], scope: 'all' },
      },
      muted: true,
    });
    // The strict input schema rejects what the lenient reader drops.
    expect(NotificationSettingsSchema.safeParse({ kinds: { bogusKind: { channels: [] } } }).success).toBe(false);
    expect(ProjectNotificationOverrideSchema.parse({ kinds: {} })).toEqual({ kinds: {}, muted: false });
  });
});

describe('prefs', () => {
  const memory = (initial: Record<string, string> = {}): PrefsStorage & { data: Record<string, string> } => {
    const data = { ...initial };
    return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) };
  };

  it('defaults: off, background-only, no sound, orphaned / stale off', () => {
    expect(parsePrefs(null)).toEqual(DEFAULT_PREFS);
    expect(DEFAULT_PREFS).toMatchObject({ enabled: false, onlyWhenHidden: true, sound: false });
    expect(DEFAULT_PREFS.kinds).toEqual({
      needsInput: true,
      blocked: true,
      done: true,
      inReview: true,
      agentRegistered: true,
      orphaned: false,
      agentStale: false,
      statusChanged: false,
      mentioned: false,
      due: false,
      projectDigest: false,
    });
  });

  it('corrupted JSON or wrong shapes fall back to defaults; unknown keys dropped; missing keys defaulted', () => {
    expect(parsePrefs('{nope')).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('[1,2]')).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('"x"')).toEqual(DEFAULT_PREFS);
    const p = parsePrefs(
      JSON.stringify({ enabled: true, sound: 'yes', extra: 1, kinds: { done: false, bogus: true } }),
    );
    expect(p).toEqual({ ...DEFAULT_PREFS, enabled: true, kinds: { ...DEFAULT_PREFS.kinds, done: false } });
    expect(p).not.toHaveProperty('extra');
  });

  it('round-trips through storage under awm.notifications.v1', () => {
    const s = memory();
    const prefs = { ...DEFAULT_PREFS, enabled: true, kinds: { ...DEFAULT_PREFS.kinds, orphaned: true } };
    expect(savePrefs(prefs, s)).toBe(true);
    expect(Object.keys(s.data)).toEqual([NOTIFY_PREFS_KEY]);
    expect(loadPrefs(s)).toEqual(prefs);
  });

  it('storage failures do not throw', () => {
    const broken: PrefsStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadPrefs(broken)).toEqual(DEFAULT_PREFS);
    expect(savePrefs(DEFAULT_PREFS, broken)).toBe(false);
  });
});

describe('gate', () => {
  const on = { ...DEFAULT_PREFS, enabled: true };

  it('notifySupport: insecure context wins, then API presence, then permission', () => {
    expect(notifySupport({ hasNotification: true, isSecureContext: false, permission: 'granted' })).toBe('insecure');
    expect(notifySupport({ hasNotification: false, isSecureContext: true })).toBe('unsupported');
    expect(notifySupport({ hasNotification: true, isSecureContext: true, permission: 'denied' })).toBe('denied');
  });

  it('shouldShow needs enabled + granted + kind on + (background or not background-only)', () => {
    const env = { support: 'granted' as const, background: true };
    expect(shouldShow(on, 'blocked', env)).toBe(true);
    expect(shouldShow(DEFAULT_PREFS, 'blocked', env)).toBe(false);
    expect(shouldShow(on, 'blocked', { ...env, support: 'denied' })).toBe(false);
    expect(shouldShow(on, 'orphaned', env)).toBe(false);
    expect(shouldShow(on, 'blocked', { ...env, background: false })).toBe(false);
    expect(shouldShow({ ...on, onlyWhenHidden: false }, 'blocked', { ...env, background: false })).toBe(true);
  });
});

describe('coalescing', () => {
  const spec = (i: number, groupKey = 'blocked|t1'): NotificationSpec => ({
    kind: 'blocked',
    title: 'Subtask blocked',
    body: `T / s${i}\nby claude`,
    tag: `awm-a${i}`,
    url: '/projects/p1/tasks/t1',
    groupKey,
    item: `s${i}`,
    plural: (n) => `${n} subtasks blocked`,
  });

  it('mergeSpecs: one spec unchanged; several -> plural title, list body, first tag', () => {
    const one = spec(1);
    expect(mergeSpecs([one])).toBe(one);
    expect(mergeSpecs([spec(1), spec(2), spec(3)])).toMatchObject({
      title: '3 subtasks blocked',
      body: 's1\ns2\ns3',
      tag: 'awm-a1',
    });
    const many = Array.from({ length: MERGED_ITEMS_MAX + 2 }, (_, i) => spec(i));
    expect(mergeSpecs(many).body.endsWith('\n…and 2 more')).toBe(true);
  });

  it('createCoalescer merges a burst per group within the window', () => {
    vi.useFakeTimers();
    try {
      const out: NotificationSpec[] = [];
      const c = createCoalescer((s) => out.push(s), 500);
      c.push(spec(1));
      c.push(spec(2));
      c.push(spec(3, 'done|t2'));
      expect(out).toEqual([]);
      vi.advanceTimersByTime(500);
      expect(out.map((s) => s.title)).toEqual(['2 subtasks blocked', 'Subtask blocked']);
      c.push(spec(4));
      c.dispose();
      vi.advanceTimersByTime(1000);
      expect(out).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('routed notifications (signed in)', () => {
  const row = (id: string, extra: Partial<InAppNotification> = {}): InAppNotification => ({
    id,
    projectId: 'p1',
    taskId: 't1',
    subtaskId: null,
    activityId: `act-${id}`,
    kind: 'blocked',
    reason: 'watching',
    title: 'Task blocked',
    body: 'Fix login\nby Ola',
    url: '/projects/p1/tasks/t1',
    actorName: 'Ola',
    createdAt: '2026-10-13T10:00:00.000Z',
    readAt: null,
    ...extra,
  });

  it('shouldShowRouted ignores the local kinds but honours enabled, permission and onlyWhenHidden', () => {
    const base = { ...DEFAULT_PREFS, enabled: true, kinds: { ...DEFAULT_PREFS.kinds, blocked: false } };
    expect(shouldShowRouted(base, { support: 'granted', background: true })).toBe(true);
    expect(shouldShowRouted(base, { support: 'granted', background: false })).toBe(false);
    expect(shouldShowRouted({ ...base, onlyWhenHidden: false }, { support: 'granted', background: false })).toBe(true);
    expect(shouldShowRouted({ ...base, enabled: false }, { support: 'granted', background: true })).toBe(false);
    expect(shouldShowRouted(base, { support: 'default', background: true })).toBe(false);
  });

  it('the tag matches Web Push (awm-<activityId>, the row id without an activity)', () => {
    expect(notificationTag(row('n1'))).toBe('awm-act-n1');
    expect(notificationTag(row('n2', { activityId: null }))).toBe('awm-n2');
    expect(specFromNotification(row('n1'))).toMatchObject({
      kind: 'blocked',
      tag: 'awm-act-n1',
      url: '/projects/p1/tasks/t1',
      groupKey: 'blocked|t1',
      item: 'Fix login',
    });
    expect(specFromNotification(row('n3', { taskId: null })).groupKey).toBe('blocked|p1');
  });

  it('takeNewNotifications returns unread, unseen rows oldest first and remembers every row', () => {
    const seen = new Set<string>(['old']);
    const rows = [row('c'), row('b', { readAt: '2026-10-13T10:01:00.000Z' }), row('a'), row('old')];
    expect(takeNewNotifications(rows, seen).map((r) => r.id)).toEqual(['a', 'c']);
    expect([...seen].sort()).toEqual(['a', 'b', 'c', 'old']);
    expect(takeNewNotifications(rows, seen)).toEqual([]);
  });
});
