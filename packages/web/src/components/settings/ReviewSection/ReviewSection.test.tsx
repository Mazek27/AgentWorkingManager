import type { Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ReviewSection } from './ReviewSection';

const project = (reviewRequired: boolean) => ({ id: 'p1', name: 'demo', reviewRequired }) as unknown as Project;

describe('ReviewSection', () => {
  it('is the #review section with one checkbox reflecting reviewRequired', () => {
    const off = renderStatic(<ReviewSection project={project(false)} />);
    expect(off).toContain('id="review"');
    expect(off).toContain('>Review gate</h2>');
    expect(off).toContain('Require human review before done');
    expect(off).not.toContain('checked=""');
    expect(off).toContain('Off: agents set their tasks to done themselves.');

    const on = renderStatic(<ReviewSection project={project(true)} />);
    expect(on).toContain('checked=""');
    expect(on).toContain('done from an agent is rejected');
  });
});
