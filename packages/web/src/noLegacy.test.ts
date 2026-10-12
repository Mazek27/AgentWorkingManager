import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guard (spec 10.4, WCR-11): the hand-written UI that the shadcn primitives replaced must not come back.
 * Reads the sources with `node:fs`; every rule lists its offenders as `file:line: text`.
 */
const src = path.dirname(fileURLToPath(import.meta.url));
const rel = (f: string) => path.relative(src, f).split(path.sep).join('/');

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

/** Every source file except this guard (its own pattern examples would match). */
const all = walk(src).filter((f) => /\.tsx?$/.test(f) && f !== fileURLToPath(import.meta.url));
const isTest = (f: string) => /\.test\.tsx?$/.test(f) || rel(f).startsWith('test/');
const code = all.filter((f) => !isTest(f));
const under = (files: string[], ...dirs: string[]) => files.filter((f) => dirs.some((d) => rel(f).startsWith(`${d}/`)));

/** Lines of `files` matching `re` (comments included: a rule that needs the word in a comment says so). */
function offenders(files: string[], re: RegExp): string[] {
  return files.flatMap((f) =>
    fs
      .readFileSync(f, 'utf8')
      .split('\n')
      .flatMap((line, i) => (re.test(line) ? [`${rel(f)}:${i + 1}: ${line.trim()}`] : [])),
  );
}

/** Matches of `re` against whole files (for JSX tags spread over several lines). */
function multilineOffenders(files: string[], re: RegExp): string[] {
  return files.flatMap((f) => {
    const text = fs.readFileSync(f, 'utf8');
    return [...text.matchAll(new RegExp(re.source, `${re.flags.replace('g', '')}g`))].map(
      (m) => `${rel(f)}:${text.slice(0, m.index).split('\n').length}: ${m[0].split('\n')[0]!.trim()}`,
    );
  });
}

const LEGACY_IMPORT = /from '@\/lib\/ui'|from '@\/components\/ui\/(Modal|Chip|OutlinePill)'|components\/ui\/index/;
const PARENT_IMPORT = /from '\.\.\/|import\('\.\.\//;
const NATIVE_SELECT = /<select[\s>]/;
const WINDOW_CONFIRM = /\bwindow\.confirm\(|(^|[^\w.])confirm\(/;
/** A DOM element (lowercase JSX tag) with a `title=` attribute: tooltips are `Tip`, names are `aria-label`. */
const DOM_TITLE = /<[a-z][\w-]*\s[^>]*?\btitle=/;
const NATIVE_DIALOG = /<dialog[\s>]|dialog\[open\]/;

// Each rule re-reads the whole source tree synchronously; under pnpm -r (server + plugin suites in parallel) one
// rule can take over 5 s without any offender, so the default timeout flakes.
describe('no legacy UI (spec 10.4)', { timeout: 30_000 }, () => {
  it('src/lib/ui.ts and the transitional shims are gone', () => {
    expect(fs.existsSync(path.join(src, 'lib/ui.ts'))).toBe(false);
    for (const shim of ['Modal', 'Chip', 'OutlinePill']) expect(fs.existsSync(path.join(src, 'components/ui', shim))).toBe(false);
  });

  it('nothing imports lib/ui, the shims or the old ui barrel', () => {
    expect(offenders(all, LEGACY_IMPORT)).toEqual([]);
  });

  it('components, pages and lib import across folders with @/ (no ../)', () => {
    expect(offenders(under(all, 'components', 'pages', 'lib'), PARENT_IMPORT)).toEqual([]);
  });

  it('src/lib holds domain folders only (plus utils.ts for shadcn cn())', () => {
    const loose = fs
      .readdirSync(path.join(src, 'lib'), { withFileTypes: true })
      .filter((e) => !e.isDirectory() && !/^utils(\.test)?\.ts$/.test(e.name))
      .map((e) => e.name);
    expect(loose).toEqual([]);
  });

  it('every component and page folder has an index.ts', () => {
    const dirs = new Set(under(code, 'components', 'pages').filter((f) => f.endsWith('.tsx')).map((f) => path.dirname(f)));
    const missing = [...dirs]
      .filter((d) => !/^(components\/[^/]+|pages\/project)$/.test(rel(d)))
      .filter((d) => !fs.existsSync(path.join(d, 'index.ts')))
      .map(rel);
    expect(dirs.size).toBeGreaterThan(100);
    expect(missing).toEqual([]);
  });

  it('no component sits directly in components/, components/<domain>/ or pages/', () => {
    const loose = under(code, 'components', 'pages')
      .filter((f) => f.endsWith('.tsx'))
      .map(rel)
      .filter((f) => /^(components\/[^/]+\.tsx|components\/[^/]+\/[^/]+\.tsx|pages\/[^/]+\.tsx|pages\/project\/[^/]+\.tsx)$/.test(f));
    expect(loose).toEqual([]);
  });

  it('no component test files sit directly in components/<domain>/ or pages/', () => {
    const loose = all
      .map(rel)
      .filter((f) => /\.test\.tsx$/.test(f))
      .filter((f) => /^(components\/[^/]+\/[^/]+|pages\/[^/]+)\.test\.tsx$/.test(f));
    expect(loose).toEqual([]);
  });

  it('no native <select>, window.confirm, <dialog> or DOM title= tooltips in app code', () => {
    const tsx = code.filter((f) => f.endsWith('.tsx'));
    const codeLines = (files: string[], re: RegExp) => offenders(files, re).filter((l) => !/:\s*(\*|\/\/|\/\*)/.test(l));
    expect(codeLines(tsx, NATIVE_SELECT)).toEqual([]);
    expect(codeLines(code, WINDOW_CONFIRM)).toEqual([]);
    expect(codeLines(code, NATIVE_DIALOG)).toEqual([]);
    expect(multilineOffenders(tsx, DOM_TITLE)).toEqual([]);
  });

  it('the patterns catch what they guard against', () => {
    expect(LEGACY_IMPORT.test("import { btn } from '@/lib/ui';")).toBe(true);
    expect(LEGACY_IMPORT.test("import { Modal } from '@/components/ui/Modal';")).toBe(true);
    expect(LEGACY_IMPORT.test("import { Badge } from '@/components/ui/Badge';")).toBe(false);
    expect(PARENT_IMPORT.test("import { x } from '../x';")).toBe(true);
    expect(PARENT_IMPORT.test("import { x } from './x';")).toBe(false);
    expect(NATIVE_SELECT.test('<select value={v}>')).toBe(true);
    expect(NATIVE_SELECT.test('<SelectTrigger>')).toBe(false);
    expect(WINDOW_CONFIRM.test("if (!window.confirm('Sure?')) return;")).toBe(true);
    expect(WINDOW_CONFIRM.test('if (confirm(text)) go();')).toBe(true);
    expect(WINDOW_CONFIRM.test('confirmDelete.ask(x)')).toBe(false);
    expect(DOM_TITLE.test('<span className="x" title="Idle" />')).toBe(true);
    expect(DOM_TITLE.test('<button\n  type="button"\n  title="Edit"\n>')).toBe(true);
    expect(DOM_TITLE.test('<EmptyState title="No tasks" />')).toBe(false);
    expect(DOM_TITLE.test('<title>AWM</title>')).toBe(false);
    expect(NATIVE_DIALOG.test("document.querySelector('dialog[open]')")).toBe(true);
  });
});
