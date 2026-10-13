import { createContext } from 'react';
import type { ProjectGates } from '@awm/shared';

/**
 * The project's gate settings for the cards of a page (provided by the Board / List pages from the loaded project):
 * `GateChip` compares a task's gate check with the current build / test command (`gates stale`). The default (null)
 * does not judge staleness.
 */
export const ProjectGatesContext = createContext<Pick<ProjectGates, 'buildCommand' | 'testCommand'> | null>(null);
