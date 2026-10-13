import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { EpicProgress, epicProgressText } from './EpicProgress';

const render = (el: ReactElement) => renderStatic(el);

describe('EpicProgress', () => {
  it('renders nothing for a task without child tasks', () => {
    expect(render(<EpicProgress counts={{ total: 0, done: 0 }} />)).toBe('');
  });

  it('shows the caption, the bar and done / total', () => {
    const html = render(<EpicProgress counts={{ total: 5, done: 2 }} />);
    expect(html).toContain('Child tasks');
    expect(html).toContain('aria-label="2 of 5 child tasks done"');
    expect(html).toContain('aria-valuenow="2"');
    expect(html).toContain('aria-valuemax="5"');
    expect(html).toContain('2 / 5');
    expect(html).toContain('data-status="todo"');
    expect(html).toContain('data-status="done"');
  });

  it('compact drops the caption', () => {
    expect(render(<EpicProgress counts={{ total: 1, done: 1 }} compact />)).not.toContain('Child tasks');
  });

  it('words the count', () => {
    expect(epicProgressText({ total: 1, done: 0 })).toBe('0 of 1 child task done');
    expect(epicProgressText({ total: 3, done: 3 })).toBe('3 of 3 child tasks done');
  });
});
