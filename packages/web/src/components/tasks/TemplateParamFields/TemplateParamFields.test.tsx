import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TemplateParamFields } from './TemplateParamFields';

describe('TemplateParamFields', () => {
  it('renders an input per param with default value, help and required mark', () => {
    const html = renderStatic(
      <TemplateParamFields
        params={[
          { name: 'version', description: 'Release version', required: true },
          { name: 'branch', default: 'main', required: false },
        ]}
        values={{ version: '', branch: 'main' }}
        onChange={() => {}}
      />,
    );
    expect(html).toContain('Run playbook');
    expect(html).toContain('id="t-param-version"');
    expect(html).toContain('Release version');
    expect(html).toContain('aria-label="required"');
    expect(html).toContain('value="main"');
  });
});
