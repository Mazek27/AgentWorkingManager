import type { Project } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ToolTraceSection } from './ToolTraceSection';

const project = (toolTrace?: boolean) => ({ id: 'p1', name: 'demo', toolTrace }) as unknown as Project;

describe('ToolTraceSection', () => {
  it('is the #tool-trace section with a switch reflecting toolTrace (absent = off)', () => {
    const off = renderStatic(<ToolTraceSection project={project()} />);
    expect(off).toContain('id="tool-trace"');
    expect(off).toContain('>Agent trace</h2>');
    expect(off).toContain('role="switch"');
    expect(off).toContain('aria-checked="false"');
    expect(off).toContain('the plugin sends no tool calls');

    const on = renderStatic(<ToolTraceSection project={project(true)} />);
    expect(on).toContain('aria-checked="true"');
    expect(on).toContain('Arguments and results are never sent');
  });
});
