import type { AuthMe, Message } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { MessageItem } from './MessageItem';

const me = (role: 'member' | 'viewer') =>
  ({
    user: { id: 'u1', name: 'Alice', role },
    authRequired: true,
    canManageUsers: false,
    canInvite: false,
  }) as unknown as AuthMe;
const renderToStaticMarkup = (ui: React.ReactElement, role: 'member' | 'viewer' = 'member') =>
  renderStatic(ui, { data: [[keys.me(), me(role)]] });

const NOW = Date.parse('2026-10-08T12:00:00Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const base: Message = {
  id: 'm1',
  projectId: 'p1',
  fromAgentId: 'a1',
  fromUserId: null,
  fromName: 'main',
  toAgentId: null,
  toName: null,
  text: 'Do not touch the timeline components.',
  createdAt: at(3_600_000),
};

describe('MessageItem', () => {
  it('renders an agent broadcast as "<strong>main</strong> to everyone · 1h ago" without a bubble', () => {
    const html = renderToStaticMarkup(<MessageItem message={base} now={NOW} />);
    expect(html).toContain('<strong class="font-semibold">main</strong>');
    expect(html).toContain('to everyone');
    expect(html).toContain('1h ago');
    expect(html).toContain('Do not touch the timeline components.');
    expect(html).not.toMatch(/[" ]bg-bg[" ]/);
    expect(html).not.toContain('data-own');
  });

  it("renders the human's own direct message as 'You to reviewer' with an accent left border", () => {
    const own: Message = { ...base, id: 'm2', fromAgentId: null, fromName: null, toAgentId: 'a2', toName: 'reviewer' };
    const html = renderToStaticMarkup(<MessageItem message={own} now={NOW} />);
    expect(html).toContain('<strong class="font-semibold">You</strong>');
    expect(html).toContain('to reviewer');
    expect(html).toContain('data-own="true"');
    expect(html).toMatch(/<li[^>]* class="[^"]*border-l-\[3px\] border-accent pl-2\.5[^"]*"/);
    expect(html).not.toMatch(/[" ]bg-bg[" ]/);
  });

  it('shows a ReactionBar with the message reactions; read-only for viewers', () => {
    const reacted: Message = { ...base, reactions: [{ emoji: '✅', count: 2, mine: true, by: ['Alice', 'main'] }] };
    const html = renderToStaticMarkup(<MessageItem message={reacted} now={NOW} />);
    expect(html).toContain('aria-label="Reactions to the message from main"');
    expect(html).toMatch(/aria-pressed="true"[^>]*aria-label="done, 2 reactions, you reacted"/);
    const viewer = renderToStaticMarkup(<MessageItem message={reacted} now={NOW} />, 'viewer');
    expect(viewer).not.toContain('aria-pressed');
    expect(viewer).toContain('data-tip="Alice, main"');
  });
});
