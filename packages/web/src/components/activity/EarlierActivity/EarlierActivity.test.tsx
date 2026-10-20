import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EarlierActivity } from './EarlierActivity';

const feed = (hasNextPage: boolean, isFetchingNextPage = false) => ({
  hasNextPage,
  isFetchingNextPage,
  fetchNextPage: () => {},
});

describe('EarlierActivity', () => {
  it('offers the next page as a link button, "Loading..." (disabled) while it loads', () => {
    expect(renderToStaticMarkup(<EarlierActivity feed={feed(true)} />)).toMatch(
      /<button type="button" class="[^"]*self-start[^"]*">Earlier activity<\/button>/,
    );
    expect(renderToStaticMarkup(<EarlierActivity feed={feed(true, true)} />)).toMatch(
      /disabled="">Loading...<\/button>/,
    );
  });

  it('renders nothing on the last page', () => {
    expect(renderToStaticMarkup(<EarlierActivity feed={feed(false)} />)).toBe('');
  });
});
