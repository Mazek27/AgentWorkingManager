import { LABEL_COLORS } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  firstUnusedColor,
  LABEL_COLOR_CLASSES,
  labelFilterOptions,
  labelFilterValue,
  labelOptions,
  pickLabelFilter,
} from './labels';

describe('LABEL_COLOR_CLASSES', () => {
  it('has chip + swatch classes for every palette colour, distinct per colour', () => {
    expect(Object.keys(LABEL_COLOR_CLASSES).sort()).toEqual([...LABEL_COLORS].sort());
    const chips = LABEL_COLORS.map((c) => LABEL_COLOR_CLASSES[c].chip);
    expect(new Set(chips).size).toBe(LABEL_COLORS.length);
    for (const c of LABEL_COLORS) {
      expect(LABEL_COLOR_CLASSES[c].chip).toMatch(/^bg-\S+ text-\S+$/);
      expect(LABEL_COLOR_CLASSES[c].swatch).toMatch(/^bg-\S+$/);
    }
  });

  it('reuses AWM tones for six colours and the label-* tokens for the other six', () => {
    expect(LABEL_COLOR_CLASSES.violet.chip).toBe('bg-purple-chip text-purple-text');
    expect(LABEL_COLOR_CLASSES.teal).toEqual({
      chip: 'bg-label-teal-bg text-label-teal-fg',
      swatch: 'bg-label-teal-fg',
      text: 'text-label-teal-fg',
      border: 'border-label-teal-fg',
    });
    expect(LABEL_COLORS.filter((c) => LABEL_COLOR_CLASSES[c].chip.includes('label-'))).toEqual([
      'orange',
      'yellow',
      'lime',
      'teal',
      'cyan',
      'pink',
    ]);
  });
});

describe('firstUnusedColor', () => {
  it('walks the palette and falls back to gray', () => {
    expect(firstUnusedColor([])).toBe('gray');
    expect(firstUnusedColor([{ color: 'gray' }, { color: 'orange' }])).toBe('red');
    expect(firstUnusedColor(LABEL_COLORS.map((color) => ({ color })))).toBe('gray');
  });
});

describe('label filter helpers', () => {
  const labels = [
    { id: 'a', name: 'api' },
    { id: 'b', name: 'bug' },
  ];

  it('options: "No labels" first, the labels, then unknown ids from the URL', () => {
    expect(labelFilterOptions(labels, []).map((o) => [o.value, o.label])).toEqual([
      ['none', 'No labels'],
      ['a', 'api'],
      ['b', 'bug'],
    ]);
    expect(labelFilterOptions(labels, ['b', 'gone']).at(-1)).toEqual({
      value: 'gone',
      label: 'Unknown label',
      textValue: 'Unknown label',
    });
    expect(labelFilterOptions(labels, 'none')).toHaveLength(3);
  });

  it('value and picks: "No labels" and ids exclude each other', () => {
    expect(labelFilterValue('none')).toEqual(['none']);
    expect(labelFilterValue(['a'])).toEqual(['a']);
    expect(pickLabelFilter(['a'], ['none', 'a'])).toBe('none');
    expect(pickLabelFilter('none', ['none', 'b'])).toEqual(['b']);
    expect(pickLabelFilter('none', [])).toEqual([]);
    expect(pickLabelFilter([], ['a', 'b'])).toEqual(['a', 'b']);
  });
});

describe('labelOptions', () => {
  it('maps labels to id-valued options with the name as text', () => {
    expect(labelOptions([{ id: 'a', name: 'bug' }])).toEqual([{ value: 'a', label: 'bug', textValue: 'bug' }]);
  });
});
