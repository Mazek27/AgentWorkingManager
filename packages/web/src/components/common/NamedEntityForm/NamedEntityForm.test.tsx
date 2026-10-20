import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/client';
import { NamedEntityForm } from './NamedEntityForm';

const mutation = { isPending: false, error: null, reset: () => {} };
const base = {
  onSubmit: () => {},
  onBack: () => {},
  submitLabel: 'Create milestone',
  canSubmit: true,
  pending: false,
  error: null,
};

describe('NamedEntityForm', () => {
  it('create: fields, Back and the submit button; no Delete', () => {
    const html = renderToStaticMarkup(
      <NamedEntityForm {...base}>
        <input id="name" />
      </NamedEntityForm>,
    );
    expect(html).toMatch(/^<form class="space-y-3"><input id="name"\/>/);
    expect(html).toContain('>Back</button>');
    expect(html).toMatch(/<button type="submit"[^>]*>Create milestone<\/button>/);
    expect(html).not.toContain('>Delete<');
  });

  it('edit: Delete (danger) opens a confirm; pending disables and relabels the submit', () => {
    const html = renderToStaticMarkup(
      <NamedEntityForm
        {...base}
        submitLabel="Save"
        pending
        deletion={{ title: 'Delete milestone', description: 'Delete "v1"?', mutation, onConfirm: () => {} }}
      >
        <input />
      </NamedEntityForm>,
    );
    expect(html).toMatch(/<button type="button" class="[^"]*border-red-button[^"]*" disabled="">Delete<\/button>/);
    expect(html).toMatch(/<button type="submit"[^>]*disabled="">Saving...<\/button>/);
  });

  it('shows a non-409 error; a 409 is left to NameField', () => {
    expect(
      renderToStaticMarkup(
        <NamedEntityForm {...base} error={new Error('Boom')}>
          x
        </NamedEntityForm>,
      ),
    ).toContain('<p role="alert" class="text-sm text-red-text">Boom</p>');
    expect(
      renderToStaticMarkup(
        <NamedEntityForm {...base} error={new ApiError(409, 'taken')}>
          x
        </NamedEntityForm>,
      ),
    ).not.toContain('taken');
  });

  it('canSubmit=false disables the submit', () => {
    expect(
      renderToStaticMarkup(
        <NamedEntityForm {...base} canSubmit={false}>
          x
        </NamedEntityForm>,
      ),
    ).toMatch(/<button type="submit"[^>]*disabled="">Create milestone<\/button>/);
  });
});
