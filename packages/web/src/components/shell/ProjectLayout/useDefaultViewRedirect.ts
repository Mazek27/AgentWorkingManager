import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';
import type { SavedView } from '@awm/shared';
import type { ProjectTab } from '@/lib/nav/nav';
import { defaultViewRedirect } from '@/lib/nav/views';

/**
 * Entering a project (its id changes, or the first load) onto the Board or List tab with no query string opens the
 * project's default view (URL replaced, so Back does not bounce). Decided once per project entry, as soon as the
 * views are loaded: later tab clicks and shared links with params never redirect (CONTRACT "Saved views").
 */
export function useDefaultViewRedirect(
  projectId: string,
  views: readonly SavedView[] | undefined,
  where: { tab: ProjectTab | null; search: string },
): void {
  const navigate = useNavigate();
  const decidedFor = useRef<string | null>(null);
  const { tab, search } = where;

  useEffect(() => {
    if (!views || decidedFor.current === projectId) return;
    decidedFor.current = projectId;
    const href = defaultViewRedirect(projectId, views, { tab, search });
    if (href) navigate(href, { replace: true });
  }, [projectId, views, tab, search, navigate]);
}
