import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EntityListSection, type EntityListSectionProps } from './EntityListSection';

type Item = { id: string; name: string };

const props = (query: EntityListSectionProps<Item>['query']): EntityListSectionProps<Item> => ({
  headingId: 'h-milestones',
  title: 'Milestones',
  intro: 'Groups of tasks.',
  newLabel: 'New milestone',
  query,
  emptyText: 'No milestones yet.',
  renderList: (items) => (
    <ul>
      {items.map((i) => (
        <li key={i.id}>{i.name}</li>
      ))}
    </ul>
  ),
  dialog: { title: (t) => (t === 'new' ? 'New milestone' : 'Edit milestone'), render: () => <p>form</p> },
});

describe('EntityListSection', () => {
  it('section card with the New button and intro; the dialog is closed', () => {
    const html = renderToStaticMarkup(
      <EntityListSection {...props({ isPending: false, error: null, data: [{ id: 'm1', name: 'v1' }] })} />,
    );
    expect(html).toContain('aria-labelledby="h-milestones"');
    expect(html).toContain('>New milestone</button>');
    expect(html).toContain('Groups of tasks.');
    expect(html).toContain('<li>v1</li>');
    expect(html).not.toContain('form');
  });

  it('loading, error and empty states', () => {
    expect(renderToStaticMarkup(<EntityListSection {...props({ isPending: true, error: null })} />)).toContain(
      'Loading...',
    );
    const err = renderToStaticMarkup(
      <EntityListSection {...props({ isPending: false, error: new Error('Boom') })} loadErrorTitle="Could not load" />,
    );
    expect(err).toContain('<p role="alert" class="text-sm text-red-text">Could not load: Boom</p>');
    expect(
      renderToStaticMarkup(<EntityListSection {...props({ isPending: false, error: null, data: [] })} />),
    ).toContain('<p class="text-sm text-muted">No milestones yet.</p>');
  });

  it('padding none pads the loading / error / empty states', () => {
    const html = renderToStaticMarkup(
      <EntityListSection {...props({ isPending: false, error: null, data: [] })} padding="none" />,
    );
    expect(html).toContain('px-5 pb-5');
    expect(html).toContain('No milestones yet.');
  });

  it('padding none keeps the list and the footer in one block (no gap above the footer)', () => {
    const html = renderToStaticMarkup(
      <EntityListSection
        {...props({ isPending: false, error: null, data: [{ id: 'm1', name: 'v1' }] })}
        padding="none"
        footer={<nav>pager</nav>}
      />,
    );
    expect(html).toContain('<div><ul><li>v1</li></ul><nav>pager</nav></div>');
  });

  it('primary New button variant', () => {
    expect(
      renderToStaticMarkup(
        <EntityListSection {...props({ isPending: false, error: null, data: [] })} newVariant="primary" />,
      ),
    ).toContain('bg-primary-btn');
  });
});
