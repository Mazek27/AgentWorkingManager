import type { DigestNotice, Project, ProjectDigestSettings, Webhook } from '@awm/shared';
import { DEFAULT_PROJECT_GATES } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { DigestSection } from './DigestSection';

const project: Project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: null,
  rootPaths: [],
  repoUrl: null,
  githubRepo: null,
  description: null,
  definitionOfDone: [],
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  autoResume: { enabled: false, delayMin: 30, maxAttempts: 2 },
  wipLimit: 0,
  reviewRequired: false,
  requireCriteria: false,
  gates: DEFAULT_PROJECT_GATES,
  prKeyMatch: true,
  visibility: 'open',
  prMergeAction: 'none',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};

const hook = (over: Partial<Webhook> = {}): Webhook => ({
  id: 'w1',
  projectId: 'p1',
  name: 'chat',
  urlDisplay: 'https://hooks.slack.com/services/…abcd',
  urlHost: 'hooks.slack.com',
  format: 'slack',
  events: ['task.status_changed'],
  toStatuses: null,
  enabled: true,
  hasSecret: false,
  headerNames: [],
  consecutiveFailures: 0,
  disabledReason: null,
  lastDelivery: null,
  userId: null,
  userName: null,
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
  ...over,
});

const saved: ProjectDigestSettings = {
  projectId: 'p1',
  cron: '0 9 * * 1',
  timezone: 'Europe/Warsaw',
  webhookId: 'w1',
  webhookName: 'chat',
  lastRunAt: '2026-10-05T07:00:00.000Z',
  nextRunAt: '2026-10-12T07:00:00.000Z',
  consecutiveFailures: 0,
  lastError: null,
  lastFailedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

const render = (
  settings: ProjectDigestSettings | null,
  webhooks: Webhook[],
  notice: DigestNotice | null = null,
  editing = true,
) =>
  renderStatic(<DigestSection project={project} defaultEditing={editing} />, {
    data: [
      [keys.digestSettings('p1'), settings],
      [keys.webhooks('p1'), webhooks],
      [keys.digestNotice('p1'), notice],
    ],
  });

describe('DigestSection', () => {
  it('is the #digest card with the Get digest action and a loading state', () => {
    const html = renderStatic(<DigestSection project={project} />);
    expect(html).toContain('<section id="digest"');
    expect(html).toContain('>Project digest</h2>');
    expect(html).toContain('>Get digest</button>');
    expect(html).toContain('Loading...');
  });

  it('without a webhook explains that one is needed and links to Webhooks', () => {
    const html = render(null, []);
    expect(html).toContain('A scheduled digest needs a webhook.');
    expect(html).toContain('href="/#webhooks"');
    expect(html).not.toContain('aria-label="Digest schedule"><div');
  });

  it('off: weekly default cron, Turn on disabled until a webhook is picked, no Turn off', () => {
    const html = render(null, [hook()]);
    expect(html).toContain('aria-label="Digest schedule"');
    expect(html).toContain('value="0 9 * * 1"');
    expect(html).toContain('Pick a webhook');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Turn on<\/button>/);
    expect(html).not.toContain('>Turn off<');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Send now<\/button>/);
  });

  it('on: shows the saved schedule, next digest in its zone, the webhook, Turn off and a disabled Save', () => {
    const html = render(saved, [hook()]);
    expect(html).toContain('value="Europe/Warsaw"');
    expect(html).toContain('chat (slack)');
    expect(html).toContain('Mon 2026-10-12 09:00');
    expect(html).toContain('>Turn off</button>');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save<\/button>/);
    expect(html).toContain('Last window ended');
    expect(html).toContain('aria-label="Next runs"');
  });

  it('saved: enabled chip, summary row with Send test, cron form hidden behind Edit', () => {
    const html = render(saved, [hook()], null, false);
    expect(html).toContain('>enabled<');
    // V14: the chip sits beside the heading, not with the Get digest action.
    expect(html).toMatch(/<h2 id="h-digest"[^>]*>Project digest<span[^>]*>.*enabled<\/span><\/h2>/);
    expect(html).toContain('Every Monday 09:00');
    expect(html).toContain('>Send test</button>');
    expect(html).toContain('>Edit</button>');
    expect(html).not.toContain('aria-label="Digest schedule"');
    expect(render(saved, [hook()])).toContain('aria-label="Digest schedule"');
  });

  it('no enabled chip while off or after auto-disable', () => {
    expect(render(null, [hook()], null, false)).not.toContain('>enabled<');
    expect(render({ ...saved, nextRunAt: null }, [hook()], null, false)).not.toContain('>enabled<');
  });

  it('warns when the picked webhook is disabled', () => {
    const html = render(saved, [hook({ enabled: false })]);
    expect(html).toContain('digests are skipped until it is enabled');
    expect(html).toContain('chat (slack, disabled)');
  });

  it('names the reason of an auto-disabled webhook', () => {
    const html = render(saved, [hook({ enabled: false, disabledReason: '10 consecutive failed deliveries' })]);
    expect(html).toContain('This webhook was disabled automatically after 10 consecutive failed deliveries');
    expect(html).toContain('text-amber-text');
  });

  it('a picked webhook that no longer exists: warning, no Save, no Send now', () => {
    const html = render({ ...saved, cron: '@daily' }, [hook({ id: 'w2', name: 'other' })]);
    expect(html).toContain('This webhook was deleted: pick another one.');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Send now<\/button>/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save<\/button>/);
  });

  it('shows the server-kept notice with Dismiss while the digest is off', () => {
    const notice: DigestNotice = {
      reason: 'webhook_deleted',
      webhookName: 'chat',
      createdAt: '2026-10-12T00:00:00.000Z',
    };
    const html = render(null, [], notice);
    expect(html).toContain('The digest was turned off because its webhook &quot;chat&quot; was deleted.');
    expect(html).toContain('>Dismiss</button>');
    expect(render(saved, [hook()], notice)).not.toContain('was deleted.');
    expect(render(null, [])).not.toContain('>Dismiss</button>');
  });

  it('email hint only when the server has SMTP on', () => {
    const withMeta = (email: boolean) =>
      renderStatic(<DigestSection project={project} />, {
        data: [
          [keys.meta(), { name: 'awm', serverVersion: '1', protocolVersion: 1, features: { ws: true, email } }],
          [keys.digestSettings('p1'), null],
          [keys.webhooks('p1'), []],
          [keys.digestNotice('p1'), null],
        ],
      });
    expect(withMeta(true)).toContain('also emails the users who opted in');
    expect(withMeta(false)).not.toContain('also emails');
  });
});
