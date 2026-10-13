import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MetricsRow } from './MetricsRow';

describe('MetricsRow', () => {
  it('renders key, truncating title and right cells', () => {
    const html = renderStatic(
      <ul>
        <MetricsRow rowKey="AWM-1" title="Hello">
          <span>cell</span>
        </MetricsRow>
      </ul>,
    );
    expect(html).toContain('font-mono');
    expect(html).toContain('AWM-1');
    expect(html).toMatch(/class="[^"]*min-w-0 flex-1 truncate[^"]*">Hello</);
    expect(html).toContain('<span>cell</span>');
    expect(html).not.toContain('opacity-60');
  });

  it('omits the key and dims', () => {
    const html = renderStatic(
      <ul>
        <MetricsRow title="T" dimmed />
      </ul>,
    );
    expect(html).not.toContain('font-mono');
    expect(html).toContain('opacity-60');
  });
});
