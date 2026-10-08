import { useProjects } from '../api/queries';
import { inboxCount } from '../lib/nav';

/** Open questions across every project (the sidebar's Inbox badge); 0 while loading. */
export function useInboxCount(): number {
  const projects = useProjects();
  return inboxCount(projects.data ?? []);
}
