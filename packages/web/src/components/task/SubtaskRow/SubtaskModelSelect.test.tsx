import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SubtaskModelSelect } from './SubtaskModelSelect';

describe('SubtaskModelSelect', () => {
  it('shows the selected model, None without one', () => {
    expect(renderStatic(<SubtaskModelSelect value="haiku" onValueChange={() => {}} />)).toMatch(
      /<span style="pointer-events:none">haiku<\/span>/,
    );
    expect(renderStatic(<SubtaskModelSelect value={null} onValueChange={() => {}} />)).toMatch(
      /<span style="pointer-events:none">None<\/span>/,
    );
  });
});
