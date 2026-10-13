import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { WorkerOutcomeChip } from './WorkerOutcomeChip';

describe('WorkerOutcomeChip', () => {
  it('in_review is green with a check icon', () => {
    const html = renderStatic(<WorkerOutcomeChip outcome="in_review" />);
    expect(html).toContain('bg-green-chip');
    expect(html).toContain('<svg');
    expect(html).toContain('font-semibold');
  });

  it('failed is red with a cross icon', () => {
    const html = renderStatic(<WorkerOutcomeChip outcome="failed" />);
    expect(html).toContain('>failed<');
    expect(html).toContain('bg-red-bg');
    expect(html).toContain('<svg');
  });

  it('stopped is neutral with a dot and no icon', () => {
    const html = renderStatic(<WorkerOutcomeChip outcome="stopped" />);
    expect(html).toContain('>stopped<');
    expect(html).not.toContain('<svg');
    expect(html).toContain('bg-col-todo');
  });
});
