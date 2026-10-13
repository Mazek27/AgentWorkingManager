import { useQuery } from '@tanstack/react-query';
import { MetaSchema } from '@awm/shared';
import { apiFetch } from '@/api/client';
import { keys } from '@/api/keys';

/** What the UI reads of `features` in `GET /api/meta`; a feature is off until the server says it is on. */
export interface ServerFeatures {
  /** SMTP is configured (`AWM_SMTP_URL`): the email channel, the digest mail and test mails exist. */
  email: boolean;
}

/** `GET /api/meta` `features`: gates the email controls (CONTRACT "Email"). Everything is off while loading or when the fetch fails. */
export function useServerFeatures(): ServerFeatures {
  const q = useQuery({
    queryKey: keys.meta(),
    queryFn: async () => MetaSchema.parse(await apiFetch<unknown>('/api/meta')),
    staleTime: 5 * 60_000,
  });
  return { email: q.data?.features?.email === true };
}
