import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Responsive toolbar (V18 mobile board): the filter controls live in the tab-bar slot, which static markup never
 * renders (it is a portal), so the classes are asserted on the source. Below md the search (flex-1) and the one
 * filter menu remain; Group and the trash toggle are hidden.
 */
const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'BoardFilters.tsx'), 'utf8');

describe('BoardFilters (responsive)', () => {
  it('search grows to fill the row below md, keeping its desktop width', () => {
    expect(source).toMatch(
      /<SearchBox[^>]*className="[^"]*\bw-\[200px\][^"]*\bmax-md:min-w-\[150px\][^"]*\bmax-md:flex-1\b/,
    );
  });

  it('hides the Group select and the trash toggle below md', () => {
    expect(source).toMatch(/<div className="max-md:hidden">\s*<GroupSelect/);
    expect(source).toMatch(/<div className="max-md:hidden">\s*<Tip/);
  });

  it('keeps the filter menu visible below md and drops the old scattered controls', () => {
    expect(source).toMatch(/<FilterMenu \{\.\.\.menu\} hideStatus \/>/);
    expect(source).not.toMatch(/More filters|TaskFilterBar|aria-label="Agent"/);
  });
});
