import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TemplateParamRows } from './TemplateParamRows';

describe('TemplateParamRows', () => {
  it('renders fields per row and an Add parameter button', () => {
    const html = renderStatic(
      <TemplateParamRows
        id="p"
        rows={[{ name: 'version', description: 'v', default: '1', required: true }]}
        onChange={() => {}}
      />,
    );
    expect(html).toContain('aria-label="Parameter 1 name"');
    expect(html).toContain('value="version"');
    expect(html).toContain('aria-label="Parameter 1 required"');
    expect(html).toContain('aria-label="Remove parameter 1"');
    expect(html).toContain('Add parameter');
  });
});
