import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InlineText } from './InlineText';

describe('InlineText', () => {
  it('display: the value with a "Click to edit" tooltip (dblclick variant says so)', () => {
    const html = renderToStaticMarkup(
      <InlineText value="Fix login" onSave={() => {}} label="Title" className="font-semibold" />,
    );
    expect(html).toContain('data-tip="Click to edit"');
    expect(html).toContain('cursor-text rounded hover:bg-chip font-semibold');
    expect(html).toContain('>Fix login<');
    expect(html).not.toContain('title=');
    expect(
      renderToStaticMarkup(<InlineText value="x" onSave={() => {}} label="Title" activation="dblclick" />),
    ).toContain('data-tip="Double-click to edit"');
  });

  it('empty value shows the muted placeholder; disabled has no tooltip; editButton adds the pencil', () => {
    expect(
      renderToStaticMarkup(
        <InlineText value={null} onSave={() => {}} label="Description" placeholder="Add a description" />,
      ),
    ).toContain('<span class="text-muted">Add a description</span>');
    expect(renderToStaticMarkup(<InlineText value="x" onSave={() => {}} label="Title" disabled />)).not.toContain(
      'data-tip',
    );
    const pencil = renderToStaticMarkup(<InlineText value="x" onSave={() => {}} label="Title" editButton />);
    expect(pencil).toContain('aria-label="Edit title"');
    expect(pencil).toContain('data-tip="Edit"');
  });
});
