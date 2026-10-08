import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { label } from '@/test/referenceClasses';
import { FormField } from './FormField';

describe('FormField', () => {
  it('default: the muted label above the control, hint as an mt-1 line', () => {
    const html = renderToStaticMarkup(
      <FormField id="ms-desc" label="Description (optional)" hint="Shown under the name">
        <input id="ms-desc" />
      </FormField>,
    );
    expect(html).toMatch(/^<div><label/);
    expect(html).toContain(`<label class="${label}" for="ms-desc">Description (optional)</label><input id="ms-desc"/>`);
    expect(html).toContain('<p class="mt-1 text-xs text-muted">Shown under the name</p>');
  });

  it('an error replaces the hint and has the describedby id', () => {
    const html = renderToStaticMarkup(
      <FormField id="g-url" label="Repository URL" hint="https only" error="Invalid URL" labelVariant="strong">
        <input id="g-url" />
      </FormField>,
    );
    expect(html).toMatch(/^<div class="flex flex-col gap-1">/);
    expect(html).toContain('text-xs font-semibold text-fg-body');
    expect(html).toContain('<span id="g-url-error" role="alert" class="text-xs text-red-text">Invalid URL</span>');
    expect(html).not.toContain('https only');
  });
});
