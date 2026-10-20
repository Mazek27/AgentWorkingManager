import type { MyNotificationSettings } from '@awm/shared';
import { defaultNotificationSettings } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { ProjectOverridesCard } from './ProjectOverridesCard';

const base: MyNotificationSettings = { global: { kinds: {} }, defaults: defaultNotificationSettings(), projects: [] };

describe('ProjectOverridesCard', () => {
  it('empty: the empty text', () => {
    const html = renderStatic(<ProjectOverridesCard settings={base} />);
    expect(html).toContain('Project overrides');
    expect(html).toContain('No project overrides.');
  });

  it('row: link, muted chip, Remove override', () => {
    const html = renderStatic(
      <ProjectOverridesCard
        settings={{ ...base, projects: [{ projectId: 'p1', override: { kinds: {}, muted: true } }] }}
      />,
      {
        data: [[keys.projects(), [{ id: 'p1', name: 'Alpha' }]]],
      },
    );
    expect(html).toContain('Alpha');
    expect(html).toContain('>muted<');
    expect(html).toContain('href="/projects/p1/settings#notifications"');
    expect(html).toContain('Remove override');
  });
});
