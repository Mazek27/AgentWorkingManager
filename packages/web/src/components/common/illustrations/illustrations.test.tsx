import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentTeam, EmptyCalendar, GhostedChat, TeamInvite } from './index';

describe('empty-state illustrations', () => {
  it.each([
    ['AgentTeam', AgentTeam],
    ['GhostedChat', GhostedChat],
    ['EmptyCalendar', EmptyCalendar],
    ['TeamInvite', TeamInvite],
  ])('%s renders a decorative SVG', (_name, Illustration) => {
    const html = renderStatic(<Illustration className="w-full" />);
    expect(html).toContain('<svg');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('title=');
  });

  it('the animated scenes disable their animation under prefers-reduced-motion', () => {
    for (const Illustration of [AgentTeam, GhostedChat, TeamInvite]) {
      expect(renderStatic(<Illustration />)).toContain('prefers-reduced-motion: reduce');
    }
  });
});
