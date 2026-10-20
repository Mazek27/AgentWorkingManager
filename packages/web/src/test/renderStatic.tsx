import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { TooltipProvider } from '@/components/ui/Tooltip';

/** A QueryClient for tests: no retries, never refetching, seeded with `[key, data]` pairs. */
export function testQueryClient(data: ReadonlyArray<readonly [QueryKey, unknown]> = []): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  for (const [key, value] of data) client.setQueryData(key, value);
  return client;
}

export interface RenderStaticOptions {
  /** Initial URL of the MemoryRouter (default `/`). */
  route?: string;
  /** Route pattern: wraps `ui` in `<Routes><Route path={path} element={ui} /></Routes>` (for `useParams`). */
  path?: string;
  queryClient?: QueryClient;
  /** Seed data for a fresh `testQueryClient` (ignored when `queryClient` is given). */
  data?: ReadonlyArray<readonly [QueryKey, unknown]>;
}

/**
 * `renderToStaticMarkup` inside the app's providers (QueryClient, MemoryRouter, TooltipProvider), so components
 * using queries, router hooks or `Tip` render in the node test environment.
 */
export function renderStatic(ui: ReactElement, opts: RenderStaticOptions = {}): string {
  const client = opts.queryClient ?? testQueryClient(opts.data);
  const element = opts.path ? (
    <Routes>
      <Route path={opts.path} element={ui} />
    </Routes>
  ) : (
    ui
  );
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <MemoryRouter initialEntries={[opts.route ?? '/']}>{element}</MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}
