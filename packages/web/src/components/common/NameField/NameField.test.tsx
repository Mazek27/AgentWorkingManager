import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import { NameField } from './NameField';

describe('NameField', () => {
  it('a required, auto-focused name input with its label', () => {
    const html = renderToStaticMarkup(
      <NameField id="ms-name" value="v1" onChange={() => {}} maxLength={80} placeholder="v1.0" error={null} />,
    );
    expect(html).toContain('for="ms-name">Name</label>');
    expect(html).toMatch(/<input[^>]*id="ms-name"[^>]*required=""/);
    expect(html).toContain('maxLength="80"');
    expect(html).toContain('placeholder="v1.0"');
    expect(html).not.toContain('role="alert"');
  });

  it('shows a 409 inline, ignores other errors', () => {
    const conflict = renderToStaticMarkup(
      <NameField
        id="ms-name"
        value="v1"
        onChange={() => {}}
        maxLength={80}
        error={new ApiError(409, 'A milestone named "v1" already exists')}
      />,
    );
    expect(conflict).toContain('aria-invalid="true"');
    expect(conflict).toContain('aria-describedby="ms-name-error"');
    expect(conflict).toContain(
      '<p id="ms-name-error" role="alert" class="mt-1 text-xs text-red-text">A milestone named &quot;v1&quot; already exists</p>',
    );
    const other = renderToStaticMarkup(
      <NameField id="ms-name" value="v1" onChange={() => {}} maxLength={80} error={new ApiError(500, 'Boom')} />,
    );
    expect(other).not.toContain('Boom');
  });
});
