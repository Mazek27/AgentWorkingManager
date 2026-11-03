import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { BudgetBar, budgetTone } from './BudgetBar';

describe('BudgetBar', () => {
  it('shows spent of limit with the percentage', () => {
    const html = renderStatic(<BudgetBar budget={{ limit: 5, spent: 4.1, pct: 82 }} />);
    expect(html).toContain('>$4.10<');
    expect(html).toContain('of $5.00 (82%)');
    expect(html).toContain('data-tone="warn"');
    expect(html).toContain('width:82%');
  });

  it('is calm below 80, destructive from 100 and never wider than the track', () => {
    expect(renderStatic(<BudgetBar budget={{ limit: 5, spent: 1, pct: 20 }} />)).toContain('data-tone="ok"');
    const over = renderStatic(<BudgetBar budget={{ limit: 5, spent: 12.5, pct: 250 }} />);
    expect(over).toContain('data-tone="over"');
    expect(over).toContain('width:100%');
    expect(over).toContain('(250%)');
  });

  it('maps the thresholds', () => {
    expect([79, 80, 99, 100].map(budgetTone)).toEqual(['ok', 'warn', 'warn', 'over']);
  });
});
