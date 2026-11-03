import { describe, expect, it } from 'vitest';
import { ToolCallCard } from '@/components/ui/ToolCallCard';
import { renderStatic } from '@/test/renderStatic';
import { ToolCallGroup } from './ToolCallGroup';

describe('ToolCallGroup', () => {
  it('sums the calls in the header and folds them', () => {
    const calls = [
      { status: 'ok' as const, ms: 1000 },
      { status: 'error' as const, ms: 400 },
      { status: 'error' as const, ms: 1000 },
    ];
    const html = renderStatic(
      <ToolCallGroup calls={calls}>
        <ToolCallCard name="Read" status="ok" ms={1000} />
      </ToolCallGroup>,
    );
    expect(html).toContain('Used 3 tools · 2 failed · 2.4s');
    expect(html).toContain('data-failed="2"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-shimmer-text');
  });

  it('shimmers while a call runs', () => {
    const html = renderStatic(
      <ToolCallGroup calls={[{ status: 'running', ms: null }]} defaultOpen>
        <ToolCallCard name="Bash" status="running" startedAt={Date.now()} />
      </ToolCallGroup>,
    );
    expect(html).toContain('data-running=""');
    expect(html).toContain('data-shimmer-text');
    expect(html).toContain('Using tools…');
    expect(html).toContain('aria-expanded="true"');
  });
});
