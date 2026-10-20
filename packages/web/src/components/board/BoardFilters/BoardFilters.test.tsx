import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Responsive toolbar (V18 mobile board): the filter controls live in the tab-bar slot, which static markup never
 * renders (it is a portal), so the classes are asserted on the source. Below md only the search (flex-1) and the
 * Agent filter remain; Group, "More filters" and the panel (with the trash toggle) are hidden.
 */
const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'BoardFilters.tsx'), 'utf8');

describe('BoardFilters (responsive)', () => {
  it('search grows to fill the row below md, keeping its desktop width', () => {
    expect(source).toMatch(
      /<SearchBox[^>]*className="[^"]*\bw-\[200px\][^"]*\bmax-md:min-w-\[150px\][^"]*\bmax-md:flex-1\b/,
    );
  });

  it('hides the Group select below md', () => {
    expect(source).toMatch(/<div className="max-md:hidden">\s*<GroupSelect/);
  });

  it('hides the More filters button and its panel below md', () => {
    expect(source).toMatch(
      /<Button className="rounded-full max-md:hidden"[^>]*aria-controls=\{BOARD_MORE_FILTERS_ID\}/,
    );
    expect(source).toMatch(/<Card id=\{BOARD_MORE_FILTERS_ID\} className="[^"]*\bmax-md:hidden\b/);
  });

  it('keeps the Agent filter visible below md', () => {
    expect(source).toMatch(/<Select\s+aria-label="Agent"/);
    expect(source).not.toMatch(/<Select\s+aria-label="Agent"[^>]*max-md:hidden/);
  });
});
