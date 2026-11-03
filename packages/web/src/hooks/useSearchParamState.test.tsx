import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetViewPrefMemory, writeViewPref } from '@/lib/nav/viewPrefs';
import { useSearchParamState, withSearchParam } from './useSearchParamState';

const parse = (raw: string | null) => (raw === 'a' || raw === 'b' || raw === 'c' ? raw : 'a');
const blocked = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

function Probe({ persist }: { persist?: string }) {
  const [v] = useSearchParamState('view', parse, { default: 'a', persist });
  return <span>{v}</span>;
}
const render = (url: string, persist?: string) =>
  renderToStaticMarkup(
    <MemoryRouter initialEntries={[url]}>
      <Probe persist={persist} />
    </MemoryRouter>,
  );

describe('useSearchParamState persist', () => {
  beforeEach(resetViewPrefMemory);

  it('reads the remembered value on a bare URL', () => {
    writeViewPref('agents', 'view', 'b', blocked);
    expect(render('/', 'agents')).toBe('<span>b</span>');
  });

  it('a param in the URL wins over the stored value', () => {
    writeViewPref('agents', 'view', 'b', blocked);
    expect(render('/?view=c', 'agents')).toBe('<span>c</span>');
  });

  it('ignores the store without persist', () => {
    writeViewPref('agents', 'view', 'b', blocked);
    expect(render('/')).toBe('<span>a</span>');
  });

  it('an unknown stored value falls back to the default', () => {
    writeViewPref('agents', 'view', 'zzz', blocked);
    expect(render('/', 'agents')).toBe('<span>a</span>');
  });
});

describe('withSearchParam', () => {
  it('removes the default, sets others', () => {
    expect(withSearchParam(new URLSearchParams('view=b&x=1'), 'view', 'a', 'a').toString()).toBe('x=1');
    expect(withSearchParam(new URLSearchParams(), 'view', 'b', 'a').toString()).toBe('view=b');
  });
});
