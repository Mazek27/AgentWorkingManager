import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ToolCallCard } from './ToolCallCard';

describe('ToolCallCard', () => {
  it('renders one line: mono name, summary, check + duration; closed by default', () => {
    const html = renderStatic(<ToolCallCard name="Read" summary="App.tsx" status="ok" ms={1234} />);
    expect(html).toContain('data-status="ok"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="Read: App.tsx"');
    expect(html).toContain('font-mono');
    expect(html).toContain('>App.tsx</span>');
    expect(html).toContain('1.2s');
    expect(html).toContain('Read finished');
    expect(html).toContain('inert=""');
  });

  it('opens by itself on failure and says Failed; openOnError=false keeps it closed', () => {
    const html = renderStatic(<ToolCallCard name="Bash" summary="git push" status="error" ms={80} />);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('Failed');
    expect(html).toContain('Bash failed');
    const closed = renderStatic(<ToolCallCard name="Bash" status="error" ms={80} openOnError={false} />);
    expect(closed).toContain('aria-expanded="false"');
  });

  it('shows MCP tools by their short name and a running call with a live stopwatch', () => {
    const html = renderStatic(
      <ToolCallCard
        name="mcp__plugin_awm_awm__claim_task"
        summary="awm: claim_task"
        status="running"
        startedAt={Date.now()}
      />,
    );
    expect(html).toContain('>claim_task</span>');
    expect(html).toContain('claim_task running');
    expect(html).toContain('animate-spin');
    expect(html).toMatch(/\d+ms|\d\.\ds/);
  });

  it('a finished call without a duration says done', () => {
    expect(renderStatic(<ToolCallCard name="Grep" status="ok" ms={null} />)).toContain('done');
  });
});
