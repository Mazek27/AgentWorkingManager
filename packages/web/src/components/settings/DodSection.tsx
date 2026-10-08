import type { Project } from '@awm/shared';
import { DefinitionOfDoneCard } from '../DefinitionOfDoneCard';

/** "Definition of Done" section of the Settings tab (`#dod`); the body lives in `DefinitionOfDoneCard`. */
export function DodSection({ project }: { project: Project }) {
  return <DefinitionOfDoneCard project={project} />;
}
