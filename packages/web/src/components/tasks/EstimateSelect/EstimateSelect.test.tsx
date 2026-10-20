import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { EstimateSelect } from './EstimateSelect';

describe('EstimateSelect', () => {
  it('shows the selected size, None without an estimate, the minutes of a minutes estimate', () => {
    expect(renderStatic(<EstimateSelect id="est" value="L" onValueChange={() => {}} />)).toMatch(
      /<span style="pointer-events:none">L ~8h<\/span>/,
    );
    expect(renderStatic(<EstimateSelect value={null} onValueChange={() => {}} />)).toMatch(
      /<span style="pointer-events:none">None<\/span>/,
    );
    expect(renderStatic(<EstimateSelect value={150} onValueChange={() => {}} disabled />)).toMatch(
      /<span style="pointer-events:none">2h30<\/span>/,
    );
  });
});
