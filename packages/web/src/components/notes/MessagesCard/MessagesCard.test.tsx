import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MessagesCard } from './MessagesCard';

describe('MessagesCard', () => {
  it('renders the heading, intro caption and 20px padding', () => {
    const html = renderStatic(<MessagesCard projectId="p1" agents={[]} />);
    expect(html).toContain('aria-labelledby="messages-heading"');
    expect(html).toContain('id="messages-heading"');
    expect(html).toContain('>Messages</h2>');
    expect(html).toContain('Agents coordinate here; you can write to them too.');
    expect(html).toContain('p-5');
  });
});
