import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useParams } from 'react-router';
import { ApiError } from '@/api/client';
import { EmptyState } from '@/components/common/EmptyState';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { Loading } from '@/components/common/Loading';
import { AppShell } from '@/components/shell/AppShell';
import { AuthGate } from '@/components/shell/AuthGate';
import { TooltipProvider } from '@/components/ui/Tooltip';
import { LiveProvider } from '@/hooks/useLiveUpdates';
import { webhooksRedirect } from '@/lib/nav/nav';

// Route-level code splitting: each page (and what only it uses, e.g. dnd-kit) is its own chunk.
const ProjectsPage = lazy(() => import('@/pages/ProjectsPage').then((m) => ({ default: m.ProjectsPage })));
const OverviewPage = lazy(() => import('@/pages/OverviewPage').then((m) => ({ default: m.OverviewPage })));
const InboxPage = lazy(() => import('@/pages/InboxPage').then((m) => ({ default: m.InboxPage })));
const AgentsPage = lazy(() => import('@/pages/AgentsPage').then((m) => ({ default: m.AgentsPage })));
const NotificationSettingsPage = lazy(() =>
  import('@/pages/NotificationSettingsPage').then((m) => ({ default: m.NotificationSettingsPage })),
);
const UsersPage = lazy(() => import('@/pages/UsersPage').then((m) => ({ default: m.UsersPage })));
const ProjectLayout = lazy(() =>
  import('@/components/shell/ProjectLayout').then((m) => ({ default: m.ProjectLayout })),
);
const BoardPage = lazy(() => import('@/pages/project/BoardPage').then((m) => ({ default: m.BoardPage })));
const ListPage = lazy(() => import('@/pages/project/ListPage').then((m) => ({ default: m.ListPage })));
const GraphPage = lazy(() => import('@/pages/project/GraphPage').then((m) => ({ default: m.GraphPage })));
const TaskPage = lazy(() => import('@/pages/TaskPage').then((m) => ({ default: m.TaskPage })));
const MilestonesPage = lazy(() =>
  import('@/pages/project/MilestonesPage').then((m) => ({ default: m.MilestonesPage })),
);
const SprintsPage = lazy(() => import('@/pages/project/SprintsPage').then((m) => ({ default: m.SprintsPage })));
const TimelinePage = lazy(() => import('@/pages/project/TimelinePage').then((m) => ({ default: m.TimelinePage })));
const MetricsPage = lazy(() => import('@/pages/project/MetricsPage').then((m) => ({ default: m.MetricsPage })));
const TipsPage = lazy(() => import('@/pages/project/TipsPage').then((m) => ({ default: m.TipsPage })));
const GlobalTipsPage = lazy(() => import('@/pages/GlobalTipsPage').then((m) => ({ default: m.GlobalTipsPage })));
const NotesPage = lazy(() => import('@/pages/project/NotesPage').then((m) => ({ default: m.NotesPage })));
const SettingsPage = lazy(() => import('@/pages/project/SettingsPage').then((m) => ({ default: m.SettingsPage })));

const DevicesPage = lazy(() => import('@/pages/DevicesPage').then((m) => ({ default: m.DevicesPage })));
const DeviceConnectPage = lazy(() =>
  import('@/pages/DeviceConnectPage').then((m) => ({ default: m.DeviceConnectPage })),
);
const InvitePage = lazy(() => import('@/pages/InvitePage').then((m) => ({ default: m.InvitePage })));

const page = (node: ReactNode) => <Suspense fallback={<Loading />}>{node}</Suspense>;

/** `/projects/:id/webhooks` (retired page) → the Settings tab, Webhooks section. */
function WebhooksRedirect() {
  const { projectId = '' } = useParams();
  return <Navigate to={webhooksRedirect(projectId)} replace />;
}

import { LIVE_STALE_MS } from '@/api/staleTime';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // WebSocket events keep most families current (api/staleTime.ts); a reconnect invalidates everything.
      staleTime: LIVE_STALE_MS,
      refetchOnWindowFocus: true,
      // A 401 shows the TokenGate at once instead of retrying.
      retry: (failureCount, error) => !(error instanceof ApiError && error.status === 401) && failureCount < 1,
    },
  },
});

/**
 * Routes (docs/plans/ui-redesign-a.md section 2.4): global pages under the AppShell sidebar; `/projects/:id/*`
 * tabs nested in ProjectLayout (index = Board); the task page outside the tab layout.
 */
export default function App() {
  // The invite page is public: it runs outside AuthGate, AppShell and LiveProvider (no token gate, no sockets).
  if (typeof window !== 'undefined' && window.location.pathname.startsWith('/invite/')) {
    return (
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <BrowserRouter>
            <Routes>
              <Route path="/invite/:token" element={page(<InvitePage />)} />
              <Route path="*" element={<EmptyState title="Page not found" />} />
            </Routes>
          </BrowserRouter>
        </TooltipProvider>
      </QueryClientProvider>
    );
  }
  // The device connect page is public too (a phone without a token, also with AWM_AUTH on).
  if (typeof window !== 'undefined' && window.location.pathname.startsWith('/devices/connect')) {
    return (
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <BrowserRouter>
            <Routes>
              <Route path="/devices/connect" element={page(<DeviceConnectPage />)} />
              <Route path="*" element={<EmptyState title="Page not found" />} />
            </Routes>
          </BrowserRouter>
        </TooltipProvider>
      </QueryClientProvider>
    );
  }
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AuthGate>
          <BrowserRouter>
            <LiveProvider>
              <ErrorBoundary>
                <Routes>
                  <Route element={<AppShell />}>
                    <Route path="/" element={page(<ProjectsPage />)} />
                    <Route path="/overview" element={page(<OverviewPage />)} />
                    <Route path="/tips" element={page(<GlobalTipsPage />)} />
                    <Route path="/inbox" element={page(<InboxPage />)} />
                    <Route path="/agents" element={page(<AgentsPage />)} />
                    <Route path="/users" element={page(<UsersPage />)} />
                    <Route path="/devices" element={page(<DevicesPage />)} />
                    <Route path="/settings/notifications" element={page(<NotificationSettingsPage />)} />
                    <Route path="/webhooks" element={<Navigate to="/" replace />} />
                    <Route path="/projects/:projectId" element={page(<ProjectLayout />)}>
                      <Route index element={page(<BoardPage />)} />
                      <Route path="list" element={page(<ListPage />)} />
                      <Route path="graph" element={page(<GraphPage />)} />
                      <Route path="milestones" element={page(<MilestonesPage />)} />
                      <Route path="sprints" element={page(<SprintsPage />)} />
                      <Route path="timeline" element={page(<TimelinePage />)} />
                      <Route path="metrics" element={page(<MetricsPage />)} />
                      <Route path="notes" element={page(<NotesPage />)} />
                      <Route path="tips" element={page(<TipsPage />)} />
                      <Route path="settings" element={page(<SettingsPage />)} />
                    </Route>
                    <Route path="/projects/:projectId/webhooks" element={<WebhooksRedirect />} />
                    <Route path="/projects/:projectId/tasks/:taskId" element={page(<TaskPage />)} />
                    <Route path="*" element={<EmptyState title="Page not found" />} />
                  </Route>
                </Routes>
              </ErrorBoundary>
            </LiveProvider>
          </BrowserRouter>
        </AuthGate>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
