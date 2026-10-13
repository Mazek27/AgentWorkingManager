import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NewProjectCard } from './NewProjectCard';

describe('NewProjectCard', () => {
  it('is a single-line dashed button', () => {
    const html = renderToStaticMarkup(<NewProjectCard onClick={() => {}} />);
    expect(html).toContain('<button type="button"');
    expect(html).toContain('border-dashed');
    expect(html).toContain('+ New project');
    expect(html).toContain('min-h-[180px]');
    expect(html).not.toContain('let an agent register itself');
  });
});
