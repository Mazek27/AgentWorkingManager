import { describe, expect, it } from 'vitest';
import type { Notice } from '@/lib/notify/stackNotices';
import { renderStatic } from '@/test/renderStatic';
import { NotificationStack } from './NotificationStack';

const notice = (id: string): Notice => ({
  id,
  badge: 'Needs input',
  tone: 'purple',
  title: `Title ${id}`,
  text: `Text ${id}`,
  action: { label: 'Answer', href: `/inbox?question=${id}` },
});

const html = (ids: string[]) => renderStatic(<NotificationStack notices={ids.map(notice)} onDismiss={() => {}} />);

describe('NotificationStack', () => {
  it('renders nothing without notices', () => {
    expect(html([])).toBe('');
  });

  it('is a labelled region with a polite live front card', () => {
    const out = html(['a', 'b']);
    expect(out).toContain('aria-label="Notifications"');
    expect(out).toContain('aria-live="polite"');
    expect(out).toContain('Title a');
    expect(out).toContain('href="/inbox?question=a"');
    expect(out).toContain('aria-label="Dismiss: Title a"');
  });

  it('hides the cards behind the front one from assistive tech', () => {
    const out = html(['a', 'b', 'c']);
    expect(out.match(/aria-hidden="true"/g)?.length).toBeGreaterThanOrEqual(2);
    expect(out.indexOf('aria-live="polite"')).toBeLessThan(out.indexOf('Title b'));
    expect(out.indexOf('Title a')).toBeLessThan(out.indexOf('aria-hidden="true"'));
  });

  it('draws at most three cards', () => {
    const out = html(['a', 'b', 'c', 'd', 'e']);
    expect(out).toContain('Title c');
    expect(out).not.toContain('Title d');
    expect(out).not.toContain('Title e');
  });
});
