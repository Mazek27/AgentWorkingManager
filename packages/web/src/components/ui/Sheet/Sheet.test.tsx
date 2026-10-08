import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Sheet, SheetContent, SheetTrigger } from './Sheet';

describe('Sheet', () => {
  it('static markup shows the trigger (dialog popup state); the panel mounts on the client', () => {
    const html = renderToStaticMarkup(
      <Sheet open={false} onOpenChange={() => {}}>
        <SheetTrigger aria-label="Open navigation">menu</SheetTrigger>
        <SheetContent title="Navigation">
          <nav>links</nav>
        </SheetContent>
      </Sheet>,
    );
    expect(html).toContain('aria-label="Open navigation"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('links');
  });
});
