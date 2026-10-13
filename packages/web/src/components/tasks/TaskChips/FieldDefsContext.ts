import { createContext } from 'react';
import type { CustomField } from '@awm/shared';

/**
 * The project's custom field definitions for the cards of a page (provided by the Board / List pages, one query for
 * all cards); `TaskChips` shows the values of the fields flagged for the surface. The default (empty) shows nothing.
 */
export const FieldDefsContext = createContext<readonly CustomField[]>([]);

/** Stable empty list while the definitions load. */
export const NO_FIELDS: readonly CustomField[] = [];
