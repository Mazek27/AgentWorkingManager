import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useCreateDeviceRequest, useDeviceRequest } from '@/api/queries';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { type ConnectPhase, DeviceConnectView } from '@/components/devices/DeviceConnectView';

/** `rd` is usable when it is an absolute http(s) URL; the server validates it for real (400), this only gives a message. */
export function validRd(rd: string | null): boolean {
  if (!rd) return false;
  try {
    const u = new URL(rd);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

/** Where an approved device goes next: the server mints the code and redirects (full load). */
export const connectTarget = (rd: string) => `/devices/connect?rd=${encodeURIComponent(rd)}`;

/**
 * `/devices/connect?rd=<url>` (public, outside the auth gate; CONTRACT "Devices and forward-auth" > Web): a name form,
 * then a waiting state that polls the request; once connected the page reloads itself so the server issues the code.
 */
export function DeviceConnectPage() {
  const [params] = useSearchParams();
  const rd = params.get('rd');
  const rdOk = rd === null || validRd(rd);
  const state = useDeviceRequest();
  const create = useCreateDeviceRequest();
  const [retry, setRetry] = useState(false);

  const status = state.data?.status;
  const connected = status === 'approved';

  // Approved: the token is issued and the cookie set; reload through the server route (it redirects to the service).
  useEffect(() => {
    if (connected && rd && validRd(rd)) window.location.assign(connectTarget(rd));
  }, [connected, rd]);

  // A 4xx on the poll (e.g. 403 host) is shown; a network blip retries on the next interval via the query.
  let phase: ConnectPhase = 'form';
  if (!rdOk) phase = 'invalid-rd';
  else if (connected) phase = 'connected';
  else if (!retry && (status === 'rejected' || status === 'revoked')) phase = status;
  else if (status === 'pending') phase = 'waiting';

  if (state.isPending && rdOk) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-bg p-4">
        <Loading />
      </main>
    );
  }
  return (
    <main className="flex min-h-screen items-center justify-center bg-bg p-4">
      <div className="flex w-full max-w-[440px] flex-col gap-3">
        <DeviceConnectView
          phase={phase}
          name={state.data?.name}
          error={create.error}
          pending={create.isPending}
          onSubmit={(name) => {
            setRetry(false);
            create.mutate({ name });
          }}
          onRetry={() => setRetry(true)}
        />
        {phase !== 'form' && <MutationError error={state.error} />}
      </div>
    </main>
  );
}
