import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ProgressTracker } from './ProgressTracker';

const steps = [
  { id: 'a', label: 'First', done: true, href: '/projects/p/settings#general' },
  { id: 'b', label: 'Second', done: false, href: '/projects/p/settings#dod' },
  { id: 'c', label: 'Third', done: false, href: '/agents' },
];

describe('ProgressTracker', () => {
  it('renders checkbox rows with aria-checked that link to their step', () => {
    const html = renderStatic(<ProgressTracker title="Project setup" steps={steps} />);
    expect(html.match(/role="checkbox"/g)).toHaveLength(3);
    expect(html).toMatch(/role="checkbox"[^>]*aria-checked="false"[^>]*href="\/projects\/p\/settings#dod"/);
    expect(html).toMatch(/role="checkbox"[^>]*aria-checked="true"/);
  });

  it('exposes the bar as a progressbar with "1 of 3 done"', () => {
    const html = renderStatic(<ProgressTracker title="Project setup" steps={steps} />);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuetext="1 of 3 done"');
    expect(html).toContain('aria-valuenow="1"');
    expect(html).toContain('aria-valuemax="3"');
  });
});
