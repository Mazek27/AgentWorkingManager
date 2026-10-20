import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Dialog, DialogContent, DialogTrigger, dialogBoxClass, overlayClass } from './Dialog';

describe('Dialog', () => {
  it('static markup shows the trigger only (the portalled box mounts on the client), open or not', () => {
    for (const open of [false, true]) {
      const html = renderToStaticMarkup(
        <Dialog open={open} onOpenChange={() => {}}>
          <DialogTrigger>New task</DialogTrigger>
          <DialogContent title="New task">
            <p>form</p>
          </DialogContent>
        </Dialog>,
      );
      expect(html).toContain('aria-haspopup="dialog"');
      expect(html).toContain(`aria-expanded="${open}"`);
      expect(html).toContain('>New task</button>');
      expect(html).not.toContain('form');
    }
  });

  it('box = the old Modal look, centred like a native modal dialog (no translate)', () => {
    const box = dialogBoxClass();
    for (const c of [
      'rounded-card',
      'border-line',
      'bg-surface',
      'p-5',
      'text-fg',
      'shadow-xl',
      'inset-0',
      'm-auto',
      'h-fit',
      'z-50',
    ]) {
      expect(box.split(' ')).toContain(c);
    }
    expect(box).toContain('w-[min(32rem,calc(100vw-2rem))]');
    expect(dialogBoxClass('wide')).toContain('w-[min(48rem,calc(100vw-2rem))]');
    expect(box).not.toContain('translate');
    expect(overlayClass).toBe('fixed inset-0 z-50 bg-black/50');
  });
});
