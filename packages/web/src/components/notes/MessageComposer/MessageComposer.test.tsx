import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGE_TEXT_MAX } from '@awm/shared';
import { MessageComposer } from './MessageComposer';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const base = { agents: [], now: NOW, text: '', onTextChange: vi.fn(), to: '', onToChange: vi.fn(), onSend: vi.fn() };

describe('MessageComposer', () => {
  it('renders a single-line input with the placeholder, labelled controls and a disabled Send when empty', () => {
    const html = renderToStaticMarkup(<MessageComposer {...base} />);
    expect(html).toContain('placeholder="Write to the agents…"');
    expect(html).toContain(`maxLength="${MESSAGE_TEXT_MAX}"`);
    expect(html).toContain('aria-label="Message"');
    expect(html).toContain('aria-label="Send to"');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('title=');
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Send<\/button>/);
  });

  it('enables Send with text and shows the counter near the limit', () => {
    const text = 'x'.repeat(MESSAGE_TEXT_MAX - 5);
    const html = renderToStaticMarkup(<MessageComposer {...base} text={text} />);
    expect(html).not.toMatch(/<button type="submit"[^>]*disabled=/);
    expect(html).toContain('5 characters left');
  });

  it('shows Sending... while pending', () => {
    const html = renderToStaticMarkup(<MessageComposer {...base} text="hi" pending />);
    expect(html).toContain('Sending...');
  });
});
