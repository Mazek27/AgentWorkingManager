import { describe, expect, it, vi } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MessageActions } from './MessageActions';

describe('MessageActions', () => {
  it('renders copy and link buttons as a labelled group, quiet until the container is hovered or focused', () => {
    const html = renderStatic(<MessageActions markdown="x" href="/p/1" label="Handoff actions" />);
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Handoff actions"');
    expect(html).toContain('aria-label="Copy as Markdown"');
    expect(html).toContain('aria-label="Copy link"');
    expect(html).toContain('group-hover/msg:opacity-100');
    expect(html).toContain('focus-within:opacity-100');
    expect(html).not.toContain('aria-label="Helpful"');
  });

  it('has a polite live region for "Copied" that is empty (screen-reader only) at rest', () => {
    const html = renderStatic(<MessageActions markdown="x" />);
    expect(html).toMatch(/<span role="status" aria-live="polite" class="[^"]*sr-only[^"]*"><\/span>/);
    expect(html).not.toContain('aria-label="Copy link"');
  });

  it('shows the thumbs when feedback is given and marks the current rating pressed', () => {
    const html = renderStatic(
      <MessageActions
        markdown="x"
        feedback={{ value: { kind: 'down', reason: null, comment: null }, onRate: vi.fn() }}
      />,
    );
    expect(html).toContain('aria-label="Helpful"');
    expect(html).toMatch(
      /aria-label="Not helpful"[^>]*aria-pressed="true"|aria-pressed="true"[^>]*aria-label="Not helpful"/,
    );
    expect(html).toMatch(/aria-label="Helpful"[^>]*aria-pressed="false"|aria-pressed="false"[^>]*aria-label="Helpful"/);
  });

  it('shows the version switcher, visible and with "next" enabled on an earlier version', () => {
    const html = renderStatic(<MessageActions markdown="x" versions={{ index: 0, count: 3, onChange: vi.fn() }} />);
    expect(html).toContain('1 / 3');
    expect(html).toContain('data-open="true"');
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Previous version"|aria-label="Previous version"[^>]*disabled=""/,
    );
    expect(html).not.toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Next version"|aria-label="Next version"[^>]*disabled=""/,
    );
  });

  it('renders the extra slot', () => {
    expect(renderStatic(<MessageActions markdown="x" extra={<b>Send back to agent</b>} />)).toContain(
      'Send back to agent',
    );
  });
});
