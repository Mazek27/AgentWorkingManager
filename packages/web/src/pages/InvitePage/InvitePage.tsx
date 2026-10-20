import { useEffect } from 'react';
import { useParams } from 'react-router';
import { ApiError } from '@/api/client';
import { useAcceptInvite, useInvitePreview } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { InviteAcceptView, InviteInvalid } from '@/components/invites/InviteAcceptForm';
import { loginUrl } from '@/lib/agents/users';

/** `/invite/:token`: public accept page (outside the auth gate). Accepting sets the login cookie, then loads the board. */
export function InvitePage() {
  const { token = '' } = useParams();
  const preview = useInvitePreview(token);
  const accept = useAcceptInvite(token);

  // The token is in the URL: never leak it through the Referer header.
  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);
    return () => meta.remove();
  }, []);

  let body;
  if (preview.isPending) body = <Loading />;
  else if (preview.error) {
    const gone = preview.error instanceof ApiError && preview.error.status === 404;
    body = gone ? <InviteInvalid /> : <MutationError error={preview.error} />;
  } else {
    body = (
      <InviteAcceptView
        preview={preview.data}
        pending={accept.isPending}
        error={accept.error}
        loginUrl={accept.data ? loginUrl(window.location.origin, accept.data.loginPath) : undefined}
        onAccept={(name) => accept.mutate({ name })}
      />
    );
  }

  return <main className="flex min-h-screen items-center justify-center bg-bg p-4">{body}</main>;
}
