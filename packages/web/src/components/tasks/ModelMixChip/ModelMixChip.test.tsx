import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ModelMixChip } from './ModelMixChip';

const mix = (o: Partial<Record<'fable' | 'opus' | 'sonnet' | 'haiku' | 'none', number>>) => ({
  opus: 0,
  sonnet: 0,
  fable: 0,
  haiku: 0,
  none: 0,
  ...o,
});

describe('ModelMixChip', () => {
  it('renders segments in order opus, sonnet, haiku with counts and a +N segment', () => {
    const html = renderStatic(
      <ModelMixChip models={mix({ haiku: 1, opus: 2, sonnet: 3, none: 1 })} status="in_progress" />,
    );
    const o = html.indexOf('bg-opus-chip');
    const s = html.indexOf('bg-sonnet-chip');
    const h = html.indexOf('bg-haiku-chip');
    expect(o).toBeGreaterThan(-1);
    expect(o).toBeLessThan(s);
    expect(s).toBeLessThan(h);
    expect(html.match(/<svg/g)).toHaveLength(3);
    expect(html).toContain('>+1<');
    expect(html).toContain('overflow-hidden');
  });

  it('skips models with zero subtasks and the +N segment without unmodelled subtasks', () => {
    const html = renderStatic(<ModelMixChip models={mix({ opus: 1, haiku: 2 })} status="todo" />);
    expect(html).not.toContain('bg-sonnet-chip');
    expect(html).not.toContain('>+');
  });

  it('falls back to a model chip for one model without unmodelled subtasks', () => {
    const html = renderStatic(<ModelMixChip models={mix({ sonnet: 4 })} status="todo" />);
    expect(html).toContain('sonnet ×4');
    expect(html).toContain('bg-sonnet-chip');
  });

  it('keeps the segmented form for one model plus unmodelled subtasks', () => {
    const html = renderStatic(<ModelMixChip models={mix({ sonnet: 4, none: 2 })} status="todo" />);
    expect(html).not.toContain('sonnet ×4');
    expect(html).toContain('>+2<');
  });

  it('renders nothing for done, undefined or no modelled subtask', () => {
    expect(renderStatic(<ModelMixChip models={mix({ opus: 1 })} status="done" />)).toBe('');
    expect(renderStatic(<ModelMixChip models={undefined} status="todo" />)).toBe('');
    expect(renderStatic(<ModelMixChip models={mix({ none: 3 })} status="todo" />)).toBe('');
  });

  it('has the tip as aria-label', () => {
    const html = renderStatic(<ModelMixChip models={mix({ opus: 2, sonnet: 3, haiku: 1, none: 1 })} status="todo" />);
    expect(html).toContain('aria-label="2 opus · 3 sonnet · 1 haiku · 1 subtask without a model"');
    const plural = renderStatic(<ModelMixChip models={mix({ opus: 1, none: 2 })} status="todo" />);
    expect(plural).toContain('aria-label="1 opus · 2 subtasks without a model"');
  });
});
