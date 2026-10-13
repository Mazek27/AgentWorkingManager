import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { useConfirm } from './useConfirm';
import { useDisclosure } from './useDisclosure';
import { useMediaQuery } from './useMediaQuery';
import { editDialogState, useEditDialog } from './useEditDialog';
import { hashTarget, useScrollToHash } from './useScrollToHash';
import { useSearchParamState, withSearchParam } from './useSearchParamState';

/** Renders a hook's initial result as JSON (static render: no effects, no updates). */
function initial<T>(hook: () => T, wrap: (el: React.ReactElement) => React.ReactElement = (el) => el): T {
  let out: T | undefined;
  function Probe() {
    out = hook();
    return null;
  }
  renderToStaticMarkup(wrap(<Probe />));
  return out!;
}

describe('useMediaQuery', () => {
  it('is false on the server / without matchMedia', () => {
    expect(initial(() => useMediaQuery('(max-width: 767px)'))).toBe(false);
  });
});

describe('useDisclosure', () => {
  it('starts closed (or open) and exposes Radix dialog props', () => {
    const d = initial(() => useDisclosure());
    expect(d.open).toBe(false);
    expect(d.dialogProps.open).toBe(false);
    expect(typeof d.dialogProps.onOpenChange).toBe('function');
    expect(initial(() => useDisclosure(true)).open).toBe(true);
  });
});

describe('useConfirm', () => {
  it('starts closed with no target', () => {
    const c = initial(() => useConfirm<{ id: string }>());
    expect(c.open).toBe(false);
    expect(c.target).toBeNull();
    expect(c.dialogProps.open).toBe(false);
  });
});

describe('useEditDialog / editDialogState', () => {
  it('derives item, isNew, key and open from the target', () => {
    expect(editDialogState(null)).toEqual({ item: null, isNew: false, key: '', open: false });
    expect(editDialogState('new')).toEqual({ item: null, isNew: true, key: 'new', open: true });
    const m = { id: 'm1', name: 'v1' };
    expect(editDialogState(m)).toEqual({ item: m, isNew: false, key: 'm1', open: true });
  });

  it('starts closed', () => {
    const e = initial(() => useEditDialog<{ id: string }>());
    expect(e.target).toBeNull();
    expect(e.dialogProps.open).toBe(false);
  });
});

describe('useSearchParamState / withSearchParam', () => {
  it('sets a value, removes the default, keeps other params', () => {
    const p = new URLSearchParams('milestone=m1');
    expect(withSearchParam(p, 'range', '7d', '24h').toString()).toBe('milestone=m1&range=7d');
    expect(withSearchParam(new URLSearchParams('range=7d&x=1'), 'range', '24h', '24h').toString()).toBe('x=1');
    // The input is not mutated.
    expect(p.toString()).toBe('milestone=m1');
  });

  it('reads and parses the param (unknown -> default)', () => {
    const parse = (raw: string | null) => (raw === '6h' || raw === '7d' ? raw : '24h');
    const at = (url: string) =>
      initial(
        () => useSearchParamState('range', parse, { default: '24h' })[0],
        (el) => <MemoryRouter initialEntries={[url]}>{el}</MemoryRouter>,
      );
    expect(at('/t?range=7d')).toBe('7d');
    expect(at('/t')).toBe('24h');
    expect(at('/t?range=bogus')).toBe('24h');
  });
});

describe('useScrollToHash / hashTarget', () => {
  it('extracts the decoded element id of a hash', () => {
    expect(hashTarget('')).toBeNull();
    expect(hashTarget('#')).toBeNull();
    expect(hashTarget('#webhooks')).toBe('webhooks');
    expect(hashTarget('#needs%20input')).toBe('needs input');
    expect(hashTarget('#bad%')).toBe('bad%');
  });

  it('renders inside a router without touching the DOM (effects do not run statically)', () => {
    expect(() =>
      initial(
        () => useScrollToHash(true),
        (el) => <MemoryRouter initialEntries={['/x#webhooks']}>{el}</MemoryRouter>,
      ),
    ).not.toThrow();
  });
});
