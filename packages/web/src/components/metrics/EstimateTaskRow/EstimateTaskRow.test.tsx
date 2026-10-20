import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { EstimateTaskRow } from './EstimateTaskRow';

const row = (actualMinutes: number) =>
  renderStatic(
    <EstimateTaskRow
      projectId="p1"
      taskId="t1"
      taskKey="AWM-12"
      title="Do it"
      estimate="M"
      actualMinutes={actualMinutes}
    />,
  );

describe('EstimateTaskRow', () => {
  it('shows key, linked title, estimate size, estimated and actual time', () => {
    const html = row(60);
    expect(html).toContain('AWM-12');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('>M<');
    expect(html).toContain('>2h<');
    expect(html).not.toMatch(/amber/);
  });

  it('turns the actual chip amber when it exceeds the estimate', () => {
    expect(row(215)).toContain('3h35');
    expect(row(215)).toMatch(/amber/);
  });
});
