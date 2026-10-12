import { describe, expect, it, vi } from 'vitest';
import type { ActivityHint, ServerEvent } from '@awm/shared';
import {
  DEFAULT_PREFS,
  MERGED_ITEMS_MAX,
  NOTIFY_PREFS_KEY,
  classify,
  createCoalescer,
  loadPrefs,
  mergeSpecs,
  notifySupport,
  parsePrefs,
  savePrefs,
  shouldShow,
} from './notify';
import type { NotificationSpec, PrefsStorage } from './notify';

const ev = (activity: Partial<ActivityHint> & Pick<ActivityHint, 'type'>, extra: Partial<ServerEvent> = {}): ServerEvent => ({
  type: 'activity.added',
  projectId: 'p1',
  taskId: 't1',
  activity: { id: 'a1', agentName: 'claude', ...activity },
  ...extra,
});

describe('classify', () => {
  it('task -> blocked', () => {
    expect(classify(ev({ type: 'task.status_changed', from: 'in_progress', status: 'blocked', title: 'Fix login' }))).toMatchObject({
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
      ev({ type: 'subtask.status_changed', status: 'blocked', title: 'Fix login', subtaskTitle: 'Write test' }, { subtaskId: 's1' }),
    );
    expect(spec).toMatchObject({ kind: 'blocked', title: 'Subtask blocked', body: 'Fix login / Write test\nby claude', item: 'Write test' });
  });

  it('task -> in_review is a "ready for review" notification, not for subtasks', () => {
    expect(classify(ev({ type: 'task.status_changed', status: 'in_review', title: 'T' }))).toMatchObject({
      kind: 'inReview',
      title: 'Ready for review',
      body: 'T\nby claude',
    });
    expect(classify(ev({ type: 'subtask.status_changed', status: 'in_review', title: 'T', subtaskTitle: 's' }))).toBeNull();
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
    expect(fresh).toMatchObject({ kind: 'agentRegistered', body: 'claude joined', url: '/projects/p1', groupKey: 'agentRegistered|p1' });
    expect(classify(ev({ type: 'agent.registered', isNew: false }, { taskId: undefined }))).toBeNull();
    expect(classify(ev({ type: 'agent.registered' }, { taskId: undefined }))).toBeNull();
  });

  it('task.orphaned and agent.stale', () => {
    expect(classify(ev({ type: 'task.orphaned', title: 'Held' }))).toMatchObject({ kind: 'orphaned', body: 'Held\nclaude went stale' });
    expect(classify(ev({ type: 'agent.stale' }, { taskId: undefined }))).toMatchObject({
      kind: 'agentStale',
      body: 'claude stopped responding',
    });
  });

  it('adds the project name when known', () => {
    expect(classify(ev({ type: 'task.status_changed', status: 'done', title: 'T' }), { projectName: 'AWM' })?.body).toBe('T\nby claude · AWM');
  });

  it('UI-originated changes (agentName null), events without a hint and other types give null', () => {
    expect(classify(ev({ type: 'task.status_changed', status: 'blocked', title: 'T', agentName: null }))).toBeNull();
    expect(classify({ type: 'activity.added', projectId: 'p1', taskId: 't1' })).toBeNull();
    expect(classify({ type: 'task.changed', projectId: 'p1', taskId: 't1' })).toBeNull();
    expect(classify(ev({ type: 'note.added' }))).toBeNull();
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
    expect(DEFAULT_PREFS.kinds).toEqual({ needsInput: true, blocked: true, done: true, inReview: true, agentRegistered: true, orphaned: false, agentStale: false });
  });

  it('corrupted JSON or wrong shapes fall back to defaults; unknown keys dropped; missing keys defaulted', () => {
    expect(parsePrefs('{nope')).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('[1,2]')).toEqual(DEFAULT_PREFS);
    expect(parsePrefs('"x"')).toEqual(DEFAULT_PREFS);
    const p = parsePrefs(JSON.stringify({ enabled: true, sound: 'yes', extra: 1, kinds: { done: false, bogus: true } }));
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
    expect(mergeSpecs([spec(1), spec(2), spec(3)])).toMatchObject({ title: '3 subtasks blocked', body: 's1\ns2\ns3', tag: 'awm-a1' });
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
