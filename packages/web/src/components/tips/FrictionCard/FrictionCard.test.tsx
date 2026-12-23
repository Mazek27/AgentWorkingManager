import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { FrictionCard } from './FrictionCard';

const card = (items: Parameters<typeof FrictionCard>[0]['items']) =>
  renderStatic(<FrictionCard projectId="p1" items={items} days="30" onDaysChange={() => {}} />);

describe('FrictionCard', () => {
  it('lists grouped lines with their count and task links', () => {
    const html = card([{ label: 'pgrep matched itself', count: 2, detail: 'other wording', taskIds: ['t1', 't2'] }]);
    expect(html).toContain('pgrep matched itself');
    expect(html).toContain('other wording');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('href="/projects/p1/tasks/t2"');
  });

  it('says when the period has none', () => {
    expect(card([])).toContain('No friction lines in this period.');
  });
});
