import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NewProjectCard } from './NewProjectCard';

describe('NewProjectCard', () => {
  it('is a dashed button with the title and hint', () => {
    const html = renderToStaticMarkup(<NewProjectCard onClick={() => {}} />);
    expect(html).toContain('<button type="button"');
    expect(html).toContain('border-dashed');
    expect(html).toContain('New project');
    expect(html).toContain('let an agent register itself');
  });
});
