import type { FlakyTest } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { FlakyTestsList } from './FlakyTestsList';

const flaky = (extra: Partial<FlakyTest>): FlakyTest => ({
  id: 'f1',
  projectId: 'p',
  file: 'src/a.test.ts',
  name: 'retries',
  count: 3,
  firstSeen: '2026-10-01T00:00:00.000Z',
  lastSeen: '2026-10-02T00:00:00.000Z',
  taskIds: ['t1'],
  ...extra,
});

describe('FlakyTestsList', () => {
  it('lists only the tests this task touched', () => {
    const html = renderStatic(
      <FlakyTestsList tests={[flaky({}), flaky({ id: 'f2', name: 'other', taskIds: ['t2'] })]} taskId="t1" />,
    );
    expect(html).toContain('flaky ×');
    expect(html).toContain('src/a.test.ts › retries');
    expect(html).toContain('last seen');
    expect(html).not.toContain('other');
  });

  it('renders nothing when none matches', () => {
    expect(renderStatic(<FlakyTestsList tests={[flaky({ taskIds: ['t2'] })]} taskId="t1" />)).toBe('');
    expect(renderStatic(<FlakyTestsList tests={[]} taskId="t1" />)).toBe('');
  });
});
