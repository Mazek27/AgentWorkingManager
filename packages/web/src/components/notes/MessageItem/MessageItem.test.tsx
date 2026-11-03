import type { Message } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageItem } from './MessageItem';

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
});
