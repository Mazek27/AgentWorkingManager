import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { StatTiles } from './StatTiles';

const render = (node: ReactElement) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);

describe('StatTiles', () => {
  it('links the four tiles to the Inbox, the anchors and the Agents page', () => {
    const html = render(<StatTiles counts={{ needsInput: 3, blocked: 1, inProgress: 3, agentsLive: 1 }} />);
    expect(html).toContain('href="/inbox"');
    expect(html).toContain('href="/#blocked"');
    expect(html).toContain('href="/#progress"');
    expect(html).toContain('href="/agents"');
    expect(html).toContain('need your input');
    expect(html).toContain('agent live');
  });
});
