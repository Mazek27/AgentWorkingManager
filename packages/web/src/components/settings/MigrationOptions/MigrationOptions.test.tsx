import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MigrationOptions, migrationOptions } from './MigrationOptions';

describe('MigrationOptions', () => {
  it('renders both checkboxes, unchecked by default', () => {
    const html = renderStatic(<MigrationOptions value={{}} onChange={() => {}} />);
    expect(html).toContain('aria-label="Keep original dates"');
    expect(html).toContain('aria-label="Assign by agent name"');
    expect(html).not.toContain('aria-checked="true"');
  });

  it('reflects the values', () => {
    const html = renderStatic(
      <MigrationOptions value={{ preserveTimestamps: true, mapAssignees: false }} onChange={() => {}} />,
    );
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  });
});

describe('migrationOptions', () => {
  it('keeps only the two migration options', () => {
    expect(migrationOptions({ skipDuplicateTitles: true, preserveTimestamps: true, columns: [] })).toEqual({
      preserveTimestamps: true,
    });
    expect(migrationOptions({ mapAssignees: false })).toEqual({ mapAssignees: false });
    expect(migrationOptions({})).toEqual({});
  });
});
