import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { card, cardBoard } from '@/test/referenceClasses';
import { Card, cardVariants } from './Card';

const set = (s: string) => new Set(s.split(/\s+/));

describe('Card', () => {
  it('radius variants = lib/ui card / cardBoard', () => {
    expect(set(cardVariants())).toEqual(set(card));
    expect(set(cardVariants({ radius: 'board' }))).toEqual(set(cardBoard));
  });

  it('renders the chosen element with extra classes and props', () => {
    const html = renderToStaticMarkup(
      <Card as="section" aria-label="Notes" className="p-5">
        body
      </Card>,
    );
    expect(html).toMatch(/^<section/);
    expect(html).toContain('aria-label="Notes"');
    expect(/class="([^"]*)"/.exec(html)![1]!.split(' ')).toEqual(
      expect.arrayContaining(['rounded-card', 'border', 'border-line', 'bg-surface', 'p-5']),
    );
    expect(renderToStaticMarkup(<Card>x</Card>)).toMatch(/^<div/);
  });
});
