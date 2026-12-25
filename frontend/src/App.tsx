import React, { Suspense, lazy } from 'react';
import { createBrowserRouter, createRoutesFromElements, Navigate, Outlet, Route, RouterProvider, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import { AppShell } from '@/components/layout/AppShell';
import { RouteBlockerBridge, UnsavedGuardProvider } from '@/components/ui/form-kit';
import { AuthProvider, useAuth } from '@/hooks/useAuth';
import { getBasePath } from '@/lib/basePath';
import { buildLoginRedirectUrl } from '@/lib/redirect';
import { ConsolePage } from '@/pages/ConsolePage';
import { LoginPage } from '@/pages/LoginPage';

const ApprovalsPage = lazy(() => import('@/pages/ApprovalsPage').then((m) => ({ default: m.ApprovalsPage })));
const CapabilitiesPage = lazy(() => import('@/pages/capabilities/CapabilitiesPage').then((m) => ({ default: m.CapabilitiesPage })));
const KnowledgeBasePage = lazy(() => import('@/pages/knowledge/KnowledgeBasePage').then((m) => ({ default: m.KnowledgeBasePage })));
const ElastAlertRulesPage = lazy(() => import('@/pages/elastalert/ElastAlertRulesPage').then((m) => ({ default: m.ElastAlertRulesPage })));
const ImStatsPage = lazy(() => import('@/pages/im_stats/ImStatsPage').then((m) => ({ default: m.ImStatsPage })));
const EsOpsStudioPage = lazy(() => import('@/pages/es_ops/EsOpsStudioPage').then((m) => ({ default: m.EsOpsStudioPage })));
const NginxDetailPage = lazy(() => import('@/pages/nginx/NginxDetailPage').then((m) => ({ default: m.NginxDetailPage })));
const NginxInstancesPage = lazy(() => import('@/pages/nginx/NginxInstancesPage').then((m) => ({ default: m.NginxInstancesPage })));
const ArchitectureHomePage = lazy(() => import('@/pages/architecture/ArchitectureHomePage').then((m) => ({ default: m.ArchitectureHomePage })));
const ArchitectureReleaseEntryPage = lazy(() => import('@/pages/architecture/ArchitectureReleaseEntryPage').then((m) => ({ default: m.ArchitectureReleaseEntryPage })));
const ArchitectureStudioPage = lazy(() => import('@/pages/architecture/ArchitectureStudioPage').then((m) => ({ default: m.ArchitectureStudioPage })));
const SettingsUsersPage = lazy(() => import('@/pages/settings/SettingsAccessPage').then((m) => ({ default: m.SettingsUsersPage })));
const SettingsApiKeysPage = lazy(() => import('@/pages/settings/SettingsApiKeysPage').then((m) => ({ default: m.SettingsApiKeysPage })));
const SettingsArchReleaseSyncPage = lazy(() => import('@/pages/settings/SettingsArchReleaseSyncPage').then((m) => ({ default: m.SettingsArchReleaseSyncPage })));
const SettingsDatasourcesPage = lazy(() => import('@/pages/settings/SettingsDatasourcesPage').then((m) => ({ default: m.SettingsDatasourcesPage })));
const SettingsElastAlertPage = lazy(() => import('@/pages/settings/SettingsElastAlertPage').then((m) => ({ default: m.SettingsElastAlertPage })));
const SettingsHealthPage = lazy(() => import('@/pages/settings/SettingsHealthPage').then((m) => ({ default: m.SettingsHealthPage })));
const SettingsHostsPage = lazy(() => import('@/pages/settings/SettingsHostsPage').then((m) => ({ default: m.SettingsHostsPage })));
const SettingsLayout = lazy(() => import('@/pages/settings/SettingsLayout').then((m) => ({ default: m.SettingsLayout })));
const SettingsModelsPage = lazy(() => import('@/pages/settings/SettingsModelsPage').then((m) => ({ default: m.SettingsModelsPage })));
const SettingsSmtpPage = lazy(() => import('@/pages/settings/SettingsSmtpPage').then((m) => ({ default: m.SettingsSmtpPage })));
const SettingsPreferencesPage = lazy(() => import('@/pages/settings/SettingsSystemPages').then((m) => ({ default: m.SettingsPreferencesPage })));

const PageLoading = <div className="flex h-full min-h-[240px] items-center justify-center text-xs text-[var(--text-subtle)]">正在加载页面…</div>;
const withLazy = (el: React.ReactNode) => <Suspense fallback={PageLoading}>{el}</Suspense>;

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 10_000 } },
});

function RequireAuth({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) {
    return <div className="flex h-screen items-center justify-center text-xs text-[var(--text-subtle)]">正在加载工作台…</div>;
  }
  if (!user) return <Navigate to={buildLoginRedirectUrl(location.pathname, location.search, location.hash)} replace />;
  return <>{children}</>;
}

function RequireAdmin({ children }: { children: React.ReactNode }) {
  const { isAdmin } = useAuth();
  if (!isAdmin) return <Navigate to="/settings/preferences" replace />;
  return <>{children}</>;
}

function RequireArchManage({ children }: { children: React.ReactNode }) {
  const { isAdmin, hasPerm } = useAuth();
  if (!isAdmin && !hasPerm('arch:manage')) return <Navigate to="/settings/preferences" replace />;
  return <>{children}</>;
}

const router = createBrowserRouter(
  createRoutesFromElements(
    <Route element={
      <UnsavedGuardProvider>
        <RouteBlockerBridge />
        <Outlet />
      </UnsavedGuardProvider>
    }>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/" element={<RequireAuth><AppShell /></RequireAuth>}>
        <Route index element={<ConsolePage />} />
        <Route path="capabilities" element={withLazy(<CapabilitiesPage />)} />
        <Route path="es-ops" element={withLazy(<EsOpsStudioPage />)} />
        <Route path="elastalert" element={withLazy(<ElastAlertRulesPage />)} />
        <Route path="im-stats" element={withLazy(<ImStatsPage />)} />
        <Route path="nginx" element={withLazy(<NginxInstancesPage />)} />
        <Route path="nginx/:instanceId" element={withLazy(<NginxDetailPage />)} />
        <Route path="architecture" element={withLazy(<ArchitectureHomePage />)} />
        <Route path="knowledge" element={withLazy(<KnowledgeBasePage />)} />
        <Route path="architecture/release-entry" element={withLazy(<ArchitectureReleaseEntryPage />)} />
        <Route path="architecture/:systemId" element={withLazy(<ArchitectureStudioPage />)} />
        <Route path="approvals" element={withLazy(<ApprovalsPage />)} />
        <Route path="settings" element={withLazy(<SettingsLayout />)}>
          <Route index element={<RequireAdmin>{withLazy(<SettingsHealthPage />)}</RequireAdmin>} />
          <Route path="models" element={<RequireAdmin>{withLazy(<SettingsModelsPage />)}</RequireAdmin>} />
          <Route path="datasources" element={<RequireAdmin>{withLazy(<SettingsDatasourcesPage />)}</RequireAdmin>} />
          <Route path="hosts" element={<RequireAdmin>{withLazy(<SettingsHostsPage />)}</RequireAdmin>} />
          <Route path="elastalert" element={<RequireAdmin>{withLazy(<SettingsElastAlertPage />)}</RequireAdmin>} />
          <Route path="smtp" element={<RequireAdmin>{withLazy(<SettingsSmtpPage />)}</RequireAdmin>} />
          <Route path="arch-release-sync" element={<RequireArchManage>{withLazy(<SettingsArchReleaseSyncPage />)}</RequireArchManage>} />
          <Route path="users" element={<RequireAdmin>{withLazy(<SettingsUsersPage />)}</RequireAdmin>} />
          <Route path="api-keys" element={<RequireAdmin>{withLazy(<SettingsApiKeysPage />)}</RequireAdmin>} />
          <Route path="access" element={<Navigate to="/settings/users" replace />} />
          <Route path="audit" element={<Navigate to="/settings" replace />} />
          <Route path="preferences" element={withLazy(<SettingsPreferencesPage />)} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Route>,
  ),
  { basename: getBasePath() || undefined },
);

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <RouterProvider router={router} />
        <Toaster
          richColors
          position="top-right"
          toastOptions={{
            classNames: {
              toast: 'lg-overlay lg-lens-refract !rounded-2xl !text-[var(--text)]',
            },
          }}
        />
      </AuthProvider>
    </QueryClientProvider>
  );
}
