import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MobileColumnSwitcher } from './MobileColumnSwitcher';

const totals = { todo: 12, in_progress: 5, blocked: 1, done: 40 };
const render = (
  hidden: Parameters<typeof MobileColumnSwitcher>[0]['hidden'] = [],
  value: 'todo' | 'blocked' = 'todo',
) =>
  renderStatic(
    <MobileColumnSwitcher
      statuses={['todo', 'in_progress', 'blocked', 'done']}
      hidden={hidden}
      totals={totals}
      value={value}
      onChange={() => {}}
    />,
  );

describe('MobileColumnSwitcher', () => {
  it('is a bottom bar hidden from md up with a labelled tablist', () => {
    const html = render();
    expect(html).toContain('fixed inset-x-0 bottom-0');
    expect(html).toContain('md:hidden');
    expect(html).toContain('aria-label="Board column"');
  });

  it('labels each segment with its count and marks the current one selected', () => {
    const html = render();
    expect(html).toContain('To do · 12');
    expect(html).toContain('In progress · 5');
    expect(html).toContain('Done · 40');
    const selected = html.match(/aria-selected="true"[^>]*>([^<]*)</g) ?? [];
    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain('To do · 12');
  });

  it('leaves hidden columns out, unless one is the current value', () => {
    expect(render(['blocked'])).not.toContain('Blocked');
    expect(render(['blocked'], 'blocked')).toContain('Blocked · 1');
  });
});
