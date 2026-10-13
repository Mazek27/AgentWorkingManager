import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { NeedsInputBadge } from './NeedsInputBadge';

describe('NeedsInputBadge', () => {
  it('purple Alert badge with icon, count only above one', () => {
    const one = renderStatic(<NeedsInputBadge count={1} />);
    expect(one).toContain('>needs input<');
    expect(one).toContain('font-semibold');
    expect(one).toContain('<svg');
    expect(one).toContain('1 open question');
    expect(renderStatic(<NeedsInputBadge count={3} />)).toContain('needs input (3)');
  });

  it('renders nothing without open questions', () => {
    expect(renderStatic(<NeedsInputBadge count={0} />)).toBe('');
  });
});
