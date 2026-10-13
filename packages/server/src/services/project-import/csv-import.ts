/**
 * CSV import (plan 3.4): column mapping, the awm / jira / asana / trello-csv / generic presets and the value maps.
 * Stub until the CSV step lands; the signature and the draft contract (`draft.ts`) are final.
 */
import type { ImportOptions, ImportPreset, ImportResult } from '@awm/shared';
import { InvalidInputError } from '../../errors.js';
import type { ImportDraft } from './draft.js';

/** A parsed CSV file: the draft plus the preview extras the service copies into `ImportResult`. */
export type CsvImportDraft = ImportDraft & {
  /** One entry per column: header, the mapped field (null = ignored) and up to 3 sample values. */
  columns: NonNullable<ImportResult['columns']>;
  detected: { preset: ImportPreset };
  /** Distinct values of the status column and what they map to (null = unmapped: todo + warning). */
  statusValues: NonNullable<ImportResult['statusValues']>;
};

/** Parses a CSV file into a draft. InvalidInputError (400) for a file it cannot read. */
export function parseCsvImport(_content: string, _options: ImportOptions): CsvImportDraft {
  throw new InvalidInputError('CSV import is not supported yet');
}
