import { useEffect } from 'react';
import { useGithubStatus } from '@/api/queries';

/**
 * `GET /api/github/status`, checked again whenever the calling component mounts: the status is cached forever, so
 * without the refetch a `gh auth login` done meanwhile would only show after a reload (Settings GitHub section,
 * the import dialog).
 */
export function useFreshGithubStatus() {
  const status = useGithubStatus();
  const { refetch } = status;
  useEffect(() => {
    void refetch();
  }, [refetch]);
  return status;
}
