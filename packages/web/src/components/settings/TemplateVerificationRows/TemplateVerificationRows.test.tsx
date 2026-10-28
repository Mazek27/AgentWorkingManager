import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TemplateVerificationRows } from './TemplateVerificationRows';

describe('TemplateVerificationRows', () => {
  it('renders a row per item and an Add check button', () => {
    const html = renderStatic(<TemplateVerificationRows id="v" items={['Tests green']} onChange={() => {}} />);
    expect(html).toContain('aria-label="Verification 1"');
    expect(html).toContain('value="Tests green"');
    expect(html).toContain('Add check');
  });
});
