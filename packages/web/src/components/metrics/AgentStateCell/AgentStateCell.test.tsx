import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentStateCell } from './AgentStateCell';

describe('AgentStateCell', () => {
  it('draws a dot and the state word in a 62px cell', () => {
    const html = renderStatic(<AgentStateCell state="live" />);
    expect(html).toContain('w-[62px]');
    expect(html).toContain('data-state="live"');
    expect(html).toContain('live</span>');
    expect(html).toContain('rounded-full');
  });

  it('draws a removed agent as a grey gone', () => {
    const html = renderStatic(<AgentStateCell state="gone" />);
    expect(html).toContain('data-state="gone"');
    expect(html).toContain('gone</span>');
    expect(html).toContain('text-muted');
    expect(html).toContain('bg-dot-idle');
  });

  it('is empty without a state', () => {
    const html = renderStatic(<AgentStateCell state={null} />);
    expect(html).toContain('w-[62px]');
    expect(html).not.toContain('rounded-full');
  });
});
