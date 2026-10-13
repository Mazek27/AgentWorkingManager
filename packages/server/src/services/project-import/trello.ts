/**
 * Trello board JSON import (plan 3.5). Stub until the Trello step lands; the signature and the draft contract
 * (`draft.ts`) are final.
 */
import type { ImportOptions, ImportResult } from '@awm/shared';
import { InvalidInputError } from '../../errors.js';
import type { ImportDraft } from './draft.js';

/** A parsed Trello board: the draft plus the list names with the status they map to. */
export type TrelloImportDraft = ImportDraft & {
  statusValues: NonNullable<ImportResult['statusValues']>;
};

/** Parses a Trello board export into a draft. InvalidInputError (400) for a file that is not a board export. */
export function parseTrello(_content: string, _options: ImportOptions): TrelloImportDraft {
  throw new InvalidInputError('Trello import is not supported yet');
}
