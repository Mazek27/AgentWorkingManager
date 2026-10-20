import { describe, expect, it, vi } from 'vitest';
import { IMMEDIATE_MAIL_KINDS, mailChannelAdapter } from './mail-channel.js';
import type { NotificationEvent, Recipient } from './notifications.js';

const recipient: Recipient = { userId: 'u1', userName: 'Ola', reason: 'watching', channels: ['inApp', 'email'] };
const event = (extra: Partial<NotificationEvent> = {}): NotificationEvent => ({
  kind: 'blocked',
  projectId: 'p1',
  taskId: 't1',
  actor: { agentId: 'a1', agentName: 'bot', userId: null, userName: null },
  title: 'Blocked: Fix login',
  body: 'waiting for the DBA',
  url: '/projects/p1/tasks/t1',
  tag: 'awm-x',
  ...extra,
});

const make = () => {
  const enqueueNotification = vi.fn((): null => null);
  const adapter = mailChannelAdapter(
    { enqueueNotification },
    { projectName: (id) => (id === 'p1' ? 'demo' : undefined) },
  );
  return { adapter, enqueueNotification };
};

describe('mailChannelAdapter', () => {
  it('is the email channel and queues the notification item, batched for ordinary kinds', () => {
    const { adapter, enqueueNotification } = make();
    expect(adapter.channel).toBe('email');
    adapter.deliver(recipient, event(), 'n1');
    expect(enqueueNotification).toHaveBeenCalledWith(
      'u1',
      {
        title: 'Blocked: Fix login',
        body: 'waiting for the DBA',
        url: '/projects/p1/tasks/t1',
        kind: 'blocked',
        reason: 'watching',
        projectName: 'demo',
        actorName: 'bot',
      },
      { immediate: false, projectId: 'p1' },
    );
  });

  it('needsInput (and mentioned) are immediate; the user is the actor without an agent; unknown project = null', () => {
    const { adapter, enqueueNotification } = make();
    expect([...IMMEDIATE_MAIL_KINDS].sort()).toEqual(['mentioned', 'needsInput']);
    adapter.deliver(
      { ...recipient, reason: 'direct' },
      event({
        kind: 'needsInput',
        projectId: 'p2',
        actor: { agentId: null, agentName: null, userId: 'u2', userName: 'Bo' },
      }),
      null,
    );
    expect(enqueueNotification).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ kind: 'needsInput', reason: 'direct', projectName: null, actorName: 'Bo' }),
      { immediate: true, projectId: 'p2' },
    );
  });

  it('never mails the projectDigest pseudo-kind (the digest queues its own mail)', () => {
    const { adapter, enqueueNotification } = make();
    adapter.deliver(recipient, event({ kind: 'projectDigest', taskId: null }), null);
    expect(enqueueNotification).not.toHaveBeenCalled();
  });
});
