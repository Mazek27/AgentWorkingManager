import type { Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { CriteriaGateSection } from './CriteriaGateSection';

const project = (requireCriteria: boolean) => ({ id: 'p1', name: 'demo', requireCriteria }) as unknown as Project;

describe('CriteriaGateSection', () => {
  it('is the #criteria section with one checkbox reflecting requireCriteria', () => {
    const off = renderStatic(<CriteriaGateSection project={project(false)} />);
    expect(off).toContain('id="criteria"');
    expect(off).toContain('>Acceptance criteria</h2>');
    expect(off).toContain('Require ticked criteria before an agent finishes');
    expect(off).not.toContain('checked=""');
    expect(off).toContain('agents get a warning about unticked criteria');

    const on = renderStatic(<CriteriaGateSection project={project(true)} />);
    expect(on).toContain('checked=""');
    expect(on).toContain('an agent cannot set a task to done or in review');
  });
});
