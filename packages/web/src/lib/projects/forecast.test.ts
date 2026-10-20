import { describe, expect, it } from 'vitest';
import { forecastFixture as forecast } from '@/test/forecastFixture';
import { burnDownGeometry, CHART_SIZE, forecastSummary, riskLabel, riskTone, showsRisk } from './forecast';

describe('risk labels', () => {
  it('maps each risk to a label and a tone', () => {
    expect([riskLabel('ok'), riskLabel('at_risk'), riskLabel('late')]).toEqual(['On track', 'At risk', 'Late']);
    expect([riskTone('ok'), riskTone('at_risk'), riskTone('late')]).toEqual(['green', 'amber', 'red']);
  });

  it('shows a chip only with a due date and open work', () => {
    expect(showsRisk({ dueDate: '2026-10-11', open: 1 })).toBe(true);
    expect(showsRisk({ dueDate: null, open: 1 })).toBe(false);
    expect(showsRisk({ dueDate: '2026-10-11', open: 0 })).toBe(false);
  });
});

describe('forecastSummary', () => {
  it('names the ETA, the due date and the uncertainty', () => {
    expect(forecastSummary(forecast())).toBe('ETA 2026-10-04 · due 2026-10-11');
    expect(forecastSummary(forecast({ uncertain: true }))).toBe(
      'ETA 2026-10-04 · due 2026-10-11 · uncertain: less than 3 days of data',
    );
    expect(forecastSummary(forecast({ etaDate: null, dueDate: null }))).toBe('No ETA: nothing closed in the last days');
    expect(forecastSummary(forecast({ open: 0 }))).toBe('Nothing open · due 2026-10-11');
  });
});

describe('burnDownGeometry', () => {
  const { width, height, pad } = CHART_SIZE;
  const innerW = width - pad.l - pad.r;
  const bottom = height - pad.b;

  it('spans the first day to the due date and scales y to the data', () => {
    const g = burnDownGeometry(forecast());
    expect(g.from).toBe('2026-10-01');
    expect(g.to).toBe('2026-10-11');
    expect(g.yMax).toBe(4);
    expect(g.dueX).toBe(width - pad.r);
    // 2 of 10 days → 20% of the inner width; open 1 of 4 → 25% of the height above the baseline
    const [x, y] = g.open.split(' ')[2]!.split(',').map(Number);
    expect(x).toBeCloseTo(pad.l + innerW * 0.2, 0);
    expect(y).toBeCloseTo(bottom - (height - pad.t - pad.b) * 0.25, 0);
    expect(g.last).toEqual({ x, y });
    expect(g.ideal.split(' ')).toHaveLength(2);
    expect(g.etaX).not.toBeNull();
  });

  it('ends at today without a due date and drops the ideal line, the due marker and an ETA past the range', () => {
    const g = burnDownGeometry(forecast({ dueDate: null, ideal: null, etaDate: '2027-01-01' }));
    expect(g.to).toBe('2026-10-03');
    expect(g.ideal).toBe('');
    expect(g.dueX).toBeNull();
    expect(g.etaX).toBeNull();
  });

  it('copes with a single point and an all-zero series', () => {
    const g = burnDownGeometry(
      forecast({
        points: [{ date: '2026-10-03', total: 0, open: 0, done: 0 }],
        dueDate: null,
        ideal: null,
        etaDate: null,
        open: 0,
      }),
    );
    expect(g.yMax).toBe(1);
    expect(g.yTicks.map((t) => t.value)).toEqual([0, 1]);
    expect(g.open).toMatch(/^[\d.]+,[\d.]+$/);
  });

  it('uses three y ticks for a tall series', () => {
    const g = burnDownGeometry(
      forecast({ points: [{ date: '2026-10-01', total: 20, open: 20, done: 0 }], ideal: null }),
    );
    expect(g.yTicks.map((t) => t.value)).toEqual([0, 10, 20]);
  });
});
