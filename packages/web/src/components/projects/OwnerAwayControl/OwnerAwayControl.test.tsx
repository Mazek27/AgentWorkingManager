import type { Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { OwnerAwayControl, OwnerAwayPanel } from './OwnerAwayControl';

const project = { id: 'p1' } as Project;
const away = { ...project, ownerAway: { until: null } } as Project;
const expired = { ...project, ownerAway: { until: '2000-01-01T00:00:00.000Z' } } as Project;

describe('OwnerAwayControl', () => {
  it('the trigger says whether away is on', () => {
    expect(renderStatic(<OwnerAwayControl project={away} />)).toContain('(on)');
    expect(renderStatic(<OwnerAwayControl project={project} />)).not.toContain('(on)');
    expect(renderStatic(<OwnerAwayControl project={expired} />)).not.toContain('(on)');
  });

  it('the panel has the switch and the optional end', () => {
    const on = renderStatic(<OwnerAwayPanel project={away} />);
    expect(on).toMatch(/role="switch" aria-checked="true"/);
    expect(on).toContain('type="datetime-local"');
    expect(on).toContain('Save end time');
    const off = renderStatic(<OwnerAwayPanel project={project} />);
    expect(off).toMatch(/role="switch" aria-checked="false"/);
    expect(off).not.toContain('Save end time');
  });
});
