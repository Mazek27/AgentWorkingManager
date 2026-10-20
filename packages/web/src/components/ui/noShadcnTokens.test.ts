import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Guard (spec 10.4, D-1): shadcn's token classes must not survive in the restyled primitives. AWM owns `bg-accent`
 * (blue) and `text-muted` (muted text), so a leftover `bg-muted` / `bg-accent` hover etc. would silently change colours.
 */
const FORBIDDEN =
  /\b(bg-background|text-foreground|text-muted-foreground|bg-popover|text-popover-foreground|ring-ring|border-input|bg-primary(?!-btn)|text-primary-foreground|bg-destructive|text-accent-foreground|bg-muted\b|animate-in|fade-in|zoom-in)/;

const dir = path.dirname(fileURLToPath(import.meta.url));

function tsxFiles(root: string): string[] {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(root, e.name);
    if (e.isDirectory()) return tsxFiles(p);
    return e.name.endsWith('.tsx') && !e.name.endsWith('.test.tsx') ? [p] : [];
  });
}

describe('src/components/ui', () => {
  it('uses no shadcn token classes and no enter/exit animations', () => {
    const files = tsxFiles(dir);
    expect(files.length).toBeGreaterThan(20);
    const offenders = files.flatMap((f) =>
      fs
        .readFileSync(f, 'utf8')
        .split('\n')
        .map((line, i) => ({ line, i }))
        .filter(({ line }) => FORBIDDEN.test(line))
        .map(({ line, i }) => `${path.relative(dir, f)}:${i + 1}: ${line.trim()}`),
    );
    expect(offenders).toEqual([]);
  });

  it('the pattern catches the shadcn defaults', () => {
    for (const bad of [
      'bg-background',
      'text-muted-foreground',
      'bg-primary text-primary-foreground',
      'bg-muted',
      'data-[state=open]:animate-in',
    ]) {
      expect(FORBIDDEN.test(bad)).toBe(true);
    }
    for (const ok of ['bg-primary-btn', 'text-muted', 'bg-surface-muted', 'border-line-input'])
      expect(FORBIDDEN.test(ok)).toBe(false);
  });
});
