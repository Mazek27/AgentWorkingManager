import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { QuickAddForm, type QuickAddFormProps } from './QuickAddForm';

const props: QuickAddFormProps = {
  id: 'subtask-new',
  label: 'New subtask',
  placeholder: 'Add a subtask',
  maxLength: 300,
  submitLabel: 'Add',
  pendingLabel: 'Adding...',
  mutation: { isPending: false, error: null },
  onAdd: () => {},
};

describe('QuickAddForm', () => {
  it('renders a labelled input and a submit button disabled while empty', () => {
    const html = renderToStaticMarkup(<QuickAddForm {...props} className="px-4 py-2.5" />);
    expect(html).toContain('<form class="px-4 py-2.5">');
    expect(html).toContain('<label for="subtask-new" class="sr-only">New subtask</label>');
    expect(html).toMatch(
      /<input class="[^"]*py-\[7px\] text-\[13px\] leading-\[calc\(1\.25\/0\.875\)\] min-w-0 flex-1" id="subtask-new"[^>]*placeholder="Add a subtask" maxLength="300"/,
    );
    expect(html).toMatch(/<button type="submit"[^>]*disabled="">Add<\/button>/);
    expect(html).not.toContain('role="alert"');
  });

  it('md size: taller input and button', () => {
    const html = renderToStaticMarkup(<QuickAddForm {...props} size="md" />);
    expect(html).toContain('min-w-0 flex-1 px-3 py-[9px]');
    expect(html).toContain('px-3.5 py-[9px]');
  });

  it('shows the pending label and the mutation error', () => {
    const html = renderToStaticMarkup(
      <QuickAddForm {...props} mutation={{ isPending: true, error: new Error('boom') }} />,
    );
    expect(html).toContain('>Adding...</button>');
    expect(html).toContain('<p role="alert" class="text-sm text-red-text mt-1">boom</p>');
  });
});
