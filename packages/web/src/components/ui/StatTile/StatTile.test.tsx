import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { StatTile } from './StatTile';

const classesOf = (html: string): string[] => [...html.matchAll(/class="([^"]*)"/g)].map((m) => m[1]!);


describe('StatTile', () => {
  it('stat tile renders a value and label; a `to` makes it a link; purple tone is the panel', () => {
    const plain = renderToStaticMarkup(<StatTile value={3} label="in progress" tone="accent" />);
    expect(plain).toContain('text-[28px]');
    expect(plain).toContain('text-accent-text');
    expect(plain).not.toContain('<a ');
    const link = renderToStaticMarkup(
      <MemoryRouter>
        <StatTile value={2} label="need your input" tone="purple" to="/inbox" />
      </MemoryRouter>,
    );
    expect(link).toContain('href="/inbox"');
    expect(link).toContain('bg-purple-panel');
    expect(link).toContain('text-purple-deep');
    expect(classesOf(link)[0]).toContain('rounded-card');
  });
});
