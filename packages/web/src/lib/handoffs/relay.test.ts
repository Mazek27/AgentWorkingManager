import { describe, expect, it } from 'vitest';
import { listItems, normaliseLine, relayStep, relaySteps } from './relay';

describe('normaliseLine', () => {
  it('strips list markers and checkboxes, collapses whitespace, ignores case', () => {
    expect(normaliseLine('  - Write   TESTS ')).toBe('write tests');
    expect(normaliseLine('* [ ] Docs')).toBe('docs');
    expect(normaliseLine('2. [x] Docs')).toBe('docs');
    expect(normaliseLine('   ')).toBe('');
  });
});

describe('listItems', () => {
  it('drops empty lines and keeps the trimmed text', () => {
    expect(listItems('- a\n\n  - B  \r\nplain')).toEqual([
      { text: '- a', key: 'a' },
      { text: '- B', key: 'b' },
      { text: 'plain', key: 'plain' },
    ]);
  });
});

describe('relayStep', () => {
  it('carries over items still in remaining or named in changed, and marks the rest lost', () => {
    const step = relayStep(
      { changed: 'x', remaining: '- Write tests\n- update docs\n- Fix the CSS bug' },
      { changed: 'Also: update docs now', remaining: '* write   TESTS\n- new item' },
    );
    expect(step.carriedOver).toEqual(['- Write tests', '- update docs']);
    expect(step.lost).toEqual(['- Fix the CSS bug']);
  });

  it('has nothing to carry or lose when the earlier handoff left nothing', () => {
    expect(relayStep({ changed: 'x', remaining: '' }, { changed: 'y', remaining: '- z' })).toEqual({
      carriedOver: [],
      lost: [],
    });
  });

  it('counts follow-ups and owner actions as open items', () => {
    const step = relayStep(
      { changed: 'x', remaining: '', followUps: [{ title: 'Add docs', why: 'w' }], ownerActions: [{ text: 'Pay' }] },
      { changed: 'y', remaining: '', followUps: [{ title: 'add docs', why: 'reworded' }] },
    );
    expect(step).toEqual({ carriedOver: ['Add docs'], lost: ['Pay'] });
  });

  it('loses everything when the next handoff mentions none of it', () => {
    expect(relayStep({ changed: 'x', remaining: '- a\n- b' }, { changed: 'y', remaining: '' }).lost).toEqual([
      '- a',
      '- b',
    ]);
  });
});

describe('relaySteps', () => {
  it('has one step per consecutive pair', () => {
    const h = (remaining: string) => ({ changed: 'c', remaining });
    expect(relaySteps([])).toEqual([]);
    expect(relaySteps([h('- a')])).toEqual([]);
    const steps = relaySteps([h('- a'), h('- a\n- b'), h('')]);
    expect(steps).toHaveLength(2);
    expect(steps[0]?.carriedOver).toEqual(['- a']);
    expect(steps[1]?.lost).toEqual(['- a', '- b']);
  });
});
