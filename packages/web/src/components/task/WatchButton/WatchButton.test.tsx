import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { WatchButtonView } from './WatchButton';

const w = (userName: string) => ({ userId: userName, userName });
const noop = () => {};

describe('WatchButtonView', () => {
  it('offers Watch with the count when the user does not watch', () => {
    const html = renderStatic(<WatchButtonView watchers={[w('ann')]} watching={false} signedIn onToggle={noop} />);
    expect(html).toContain('Watch');
    expect(html).not.toContain('Watching');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('>1<');
    expect(html).not.toContain('disabled=""');
  });

  it('draws the watcher count as a Data square ring, not a semantic pill', () => {
    const html = renderStatic(
      <WatchButtonView watchers={[w('ann'), w('bob'), w('cy')]} watching={false} signedIn onToggle={noop} />,
    );
    expect(html).toMatch(/<span class="[^"]*rounded-\[4px\][^"]*font-mono[^"]*shadow-\[inset[^"]*"[^>]*>3<\/span>/);
    expect(html).not.toMatch(/<span class="[^"]*rounded-full[^"]*>3<\/span>/);
  });

  it('shows Watching when the user watches', () => {
    const html = renderStatic(<WatchButtonView watchers={[w('ann'), w('bob')]} watching signedIn onToggle={noop} />);
    expect(html).toContain('Watching');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('>2<');
  });

  it('is disabled while pending', () => {
    expect(renderStatic(<WatchButtonView watchers={[]} watching={false} signedIn pending onToggle={noop} />)).toContain(
      'disabled=""',
    );
  });

  it('is disabled for anonymous viewers', () => {
    const html = renderStatic(<WatchButtonView watchers={[]} watching={false} signedIn={false} onToggle={noop} />);
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('aria-pressed');
  });
});
