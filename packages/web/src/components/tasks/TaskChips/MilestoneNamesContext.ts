import { createContext } from 'react';

/**
 * Milestone names by id for the cards of a page (provided by the Board / List pages); a card shows a chip with
 * the name of its milestone when known. The default (empty) map shows nothing.
 */
export const MilestoneNamesContext = createContext<ReadonlyMap<string, string>>(new Map());
