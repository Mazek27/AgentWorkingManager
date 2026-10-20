import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LABEL_COLOR_CLASSES } from '@/lib/tasks/labels';
import { ProjectTile, projectTileTone } from './ProjectTile';

describe('ProjectTile', () => {
  it('shows the first two characters of the key, decorative', () => {
    const html = renderToStaticMarkup(<ProjectTile projectKey="AWM" />);
    expect(html).toContain('>AW<');
    expect(html).toContain('uppercase');
    expect(html).toContain('font-bold');
    expect(html).toContain('rounded-[5px]');
    expect(html).toContain('aria-hidden="true"');
    expect(renderToStaticMarkup(<ProjectTile projectKey="X" />)).toContain('>X<');
  });

  it('md is 28px, sm is 20px', () => {
    const md = renderToStaticMarkup(<ProjectTile projectKey="AWM" />);
    expect(md).toContain('size-7');
    expect(md).toContain('text-xs');
    const sm = renderToStaticMarkup(<ProjectTile projectKey="AWM" size="sm" />);
    expect(sm).toContain('size-5');
    expect(sm).toContain('text-[10px]');
  });

  it('the same key gets the same tone class', () => {
    const a = renderToStaticMarkup(<ProjectTile projectKey="AWM" />);
    const b = renderToStaticMarkup(<ProjectTile projectKey="AWM" size="sm" />);
    const chip = LABEL_COLOR_CLASSES[projectTileTone('AWM')].chip;
    expect(a).toContain(chip);
    expect(b).toContain(chip);
  });

  it('different keys can map to different tones, never gray or red', () => {
    const keys = ['AWM', 'WEB', 'API', 'OPS', 'DOC', 'CORE', 'X', 'Y', 'Z', 'LAB'];
    const tones = new Set(keys.map(projectTileTone));
    expect(tones.size).toBeGreaterThan(1);
    for (const t of tones) expect(['gray', 'red']).not.toContain(t);
  });

  it('empty is neutral instead of the hashed tone', () => {
    const html = renderToStaticMarkup(<ProjectTile projectKey="AWM" empty />);
    expect(html).toContain('bg-chip text-muted');
    expect(html).not.toContain(LABEL_COLOR_CLASSES[projectTileTone('AWM')].chip);
  });

  it('the hash is stable for fixed keys', () => {
    expect(['AWM', 'WEB', 'API'].map(projectTileTone)).toMatchInlineSnapshot(`
      [
        "orange",
        "teal",
        "pink",
      ]
    `);
  });
});
