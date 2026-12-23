import type { Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { DodSection } from './DodSection';

describe('DodSection', () => {
  it('shows a labelled phase select per item; no phase = before merge', () => {
    const project = {
      id: 'p',
      definitionOfDone: [
        { id: 'a', text: 'Tests pass' },
        { id: 'b', text: 'Deployed', phase: 'after-merge' },
      ],
    } as unknown as Project;
    const [, first, second] = renderStatic(<DodSection project={project} />).split('<li');
    expect(first).toContain('aria-label="When to check: Tests pass"');
    expect(first).toMatch(/>Before merge<\/span><\/span>/);
    expect(second).toContain('aria-label="When to check: Deployed"');
    expect(second).toMatch(/>After merge<\/span><\/span>/);
  });
});
