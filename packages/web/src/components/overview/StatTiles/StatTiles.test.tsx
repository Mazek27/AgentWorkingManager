import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { StatTiles } from './StatTiles';

const render = (node: ReactElement) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);

describe('StatTiles', () => {
  it('links the tiles to the Inbox, the anchors and the Agents page; the risk tile only when milestones are at risk', () => {
    const html = render(
      <StatTiles counts={{ needsInput: 3, blocked: 1, inProgress: 3, agentsLive: 1, milestonesAtRisk: 2 }} />,
    );
    expect(html).toContain('href="/#milestones-at-risk"');
    expect(html).toContain('milestones at risk');
    expect(html).toContain('href="/inbox"');
    expect(html).toContain('href="/#blocked"');
    expect(html).toContain('href="/#progress"');
    expect(html).toContain('href="/agents"');
    expect(html).toContain('need your input');
    expect(html).toContain('agent live');
  });

  it('shows the milestone risk tile without a link when nothing is at risk', () => {
    const html = render(
      <StatTiles counts={{ needsInput: 0, blocked: 0, inProgress: 0, agentsLive: 0, milestonesAtRisk: 0 }} />,
    );
    expect(html).toContain('milestones at risk');
    expect(html).not.toContain('milestones-at-risk');
  });
});
