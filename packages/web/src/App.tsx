import { Suspense, lazy } from 'react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Route, Routes } from 'react-router';
import { ApiError } from './api/client';
import { Layout } from './components/Layout';
import { AuthGate } from './components/TokenGate';
import { LiveProvider } from './hooks/useLiveUpdates';
import { EmptyState, Loading } from './components/EmptyState';

// Route-level code splitting: each page (and what only it uses, e.g. dnd-kit) is its own chunk.
const ProjectsPage = lazy(() => import('./pages/ProjectsPage').then((m) => ({ default: m.ProjectsPage })));
const OverviewPage = lazy(() => import('./pages/OverviewPage').then((m) => ({ default: m.OverviewPage })));
const ProjectPage = lazy(() => import('./pages/ProjectPage').then((m) => ({ default: m.ProjectPage })));
const TaskPage = lazy(() => import('./pages/TaskPage').then((m) => ({ default: m.TaskPage })));
const TimelinePage = lazy(() => import('./pages/TimelinePage').then((m) => ({ default: m.TimelinePage })));
const WebhooksPage = lazy(() => import('./pages/WebhooksPage').then((m) => ({ default: m.WebhooksPage })));

const page = (node: ReactNode) => <Suspense fallback={<Loading />}>{node}</Suspense>;

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      refetchOnWindowFocus: true,
      // A 401 shows the TokenGate at once instead of retrying.
      retry: (failureCount, error) => !(error instanceof ApiError && error.status === 401) && failureCount < 1,
    },
  },
});

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthGate>
        <LiveProvider>
          <BrowserRouter>
            <Routes>
              <Route element={<Layout />}>
                <Route path="/" element={page(<ProjectsPage />)} />
                <Route path="/overview" element={page(<OverviewPage />)} />
                <Route path="/projects/:projectId" element={page(<ProjectPage />)} />
                <Route path="/projects/:projectId/tasks/:taskId" element={page(<TaskPage />)} />
                <Route path="/projects/:projectId/timeline" element={page(<TimelinePage />)} />
                <Route path="/projects/:projectId/webhooks" element={page(<WebhooksPage />)} />
                <Route path="*" element={<EmptyState title="Page not found" />} />
              </Route>
            </Routes>
          </BrowserRouter>
        </LiveProvider>
      </AuthGate>
    </QueryClientProvider>
  );
}
