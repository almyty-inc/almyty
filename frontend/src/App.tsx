import { useEffect, useMemo } from 'react'
import { Routes, Route, Navigate, Outlet, createRoutesFromElements, useLocation } from 'react-router-dom'

import { RouteErrorView } from '@/components/layout/route-error'

import { lazyWithRetry as lazy } from '@/lib/lazy-with-retry'

// Layout components (kept eager — needed for every route).
// Each layout owns its own <Suspense> boundary so the shell
// (sidebar, header, main landmark) stays mounted while the
// lazy page chunk is fetching. A top-level Suspense would
// unmount the entire layout every navigation — on fresh-signup
// users hitting a fat chunk like /tools that looked like a
// 5–10s blank-screen regression in the Playwright smoke suite.
import { AuthLayout } from '@/components/layout/auth-layout'
import { DashboardLayout } from '@/components/layout/dashboard-layout'
import { Toaster } from '@/components/ui/toaster'

// Auth pages (kept eager — first thing users see)
import { ForgotPasswordPage } from '@/pages/auth/forgot-password'
import { LoginPage } from '@/pages/auth/login'
import { SsoErrorPage } from '@/pages/auth/sso-error'
import { OAuthConsentPage } from '@/pages/oauth/consent'
import { RegisterPage } from '@/pages/auth/register'
import { ResetPasswordPage } from '@/pages/auth/reset-password'
import { VerifyEmailPage } from '@/pages/auth/verify-email'

// Store
import { useAuthStore } from '@/store/auth'

// Analytics — fire a PostHog $pageview on every client-side route change.
import { usePageviews } from '@/hooks/use-pageviews'

// Lazy-loaded pages — code-split into separate chunks
const DashboardPage = lazy(() => import('@/pages/dashboard').then(m => ({ default: m.DashboardPage })))
const GuidePage = lazy(() => import('@/pages/guide').then(m => ({ default: m.GuidePage })))
const GatewaysPage = lazy(() => import('@/pages/gateways').then(m => ({ default: m.GatewaysPage })))
const GatewayDetailPage = lazy(() => import('@/pages/gateway-detail').then(m => ({ default: m.GatewayDetailPage })))
const GatewayNewPage = lazy(() => import('@/pages/gateway-new').then(m => ({ default: m.GatewayNewPage })))
const GatewayEditPage = lazy(() => import('@/pages/gateway-edit').then(m => ({ default: m.GatewayEditPage })))
const AgentChannelNewPage = lazy(() => import('@/pages/agent-channel-new').then(m => ({ default: m.AgentChannelNewPage })))
const AgentChannelPage = lazy(() => import('@/pages/agent-channel').then(m => ({ default: m.AgentChannelPage })))
const AgentChannelSigningNewPage = lazy(() => import('@/pages/agent-channel-signing-new').then(m => ({ default: m.AgentChannelSigningNewPage })))
const AgentPublicSettingsPage = lazy(() => import('@/pages/agent-public-settings').then(m => ({ default: m.AgentPublicSettingsPage })))
const AgentVisitorDataPage = lazy(() => import('@/pages/agent-visitor-data').then(m => ({ default: m.AgentVisitorDataPage })))
const AgentSchedulePage = lazy(() => import('@/pages/agent-schedule').then(m => ({ default: m.AgentSchedulePage })))
const AgentAlwaysOnPage = lazy(() => import('@/pages/agent-always-on').then(m => ({ default: m.AgentAlwaysOnPage })))
const ApisPage = lazy(() => import('@/pages/apis').then(m => ({ default: m.ApisPage })))
const ApiDetailPage = lazy(() => import('@/pages/api-detail').then(m => ({ default: m.ApiDetailPage })))
const ApiNewPage = lazy(() => import('@/pages/api-new').then(m => ({ default: m.ApiNewPage })))
const ApiEditPage = lazy(() => import('@/pages/api-edit').then(m => ({ default: m.ApiEditPage })))
const ApiImportPage = lazy(() => import('@/pages/api-import').then(m => ({ default: m.ApiImportPage })))
const ApiSetupPage = lazy(() => import('@/pages/api-setup').then(m => ({ default: m.ApiSetupPage })))
const ApiNewSdkPage = lazy(() => import('@/pages/api-new-sdk').then(m => ({ default: m.ApiNewSdkPage })))
const ApiNewHttpPage = lazy(() => import('@/pages/api-new-http').then(m => ({ default: m.ApiNewHttpPage })))
const ApiNewProviderPage = lazy(() => import('@/pages/api-new-provider').then(m => ({ default: m.ApiNewProviderPage })))
const ApiNewDescriptionPage = lazy(() => import('@/pages/api-new-description').then(m => ({ default: m.ApiNewDescriptionPage })))
const ToolsPage = lazy(() => import('@/pages/tools').then(m => ({ default: m.ToolsPage })))
const ToolDetailPage = lazy(() => import('@/pages/tool-detail').then(m => ({ default: m.ToolDetailPage })))
const ToolNewPage = lazy(() => import('@/pages/tool-new').then(m => ({ default: m.ToolNewPage })))
const ToolPublishPage = lazy(() => import('@/pages/tool-publish').then(m => ({ default: m.ToolPublishPage })))
const McpServerNewPage = lazy(() => import('@/pages/mcp-server-new').then(m => ({ default: m.McpServerNewPage })))
const ModelsPage = lazy(() => import('@/pages/models').then(m => ({ default: m.ModelsPage })))
const ConnectProviderPage = lazy(() => import('@/pages/models-connect').then(m => ({ default: m.ConnectProviderPage })))
const ProviderPage = lazy(() => import('@/pages/provider').then(m => ({ default: m.ProviderPage })))
const HostedModelPage = lazy(() => import('@/pages/hosted-model').then(m => ({ default: m.HostedModelPage })))
const AnalyticsPage = lazy(() => import('@/pages/analytics').then(m => ({ default: m.AnalyticsPage })))
const CredentialsPage = lazy(() => import('@/pages/credentials').then(m => ({ default: m.CredentialsPage })))
const AddCredentialPage = lazy(() => import('@/pages/credential-new').then(m => ({ default: m.AddCredentialPage })))
const MemoryNewPage = lazy(() => import('@/pages/memory-new').then(m => ({ default: m.MemoryNewPage })))
const MemoryMovePage = lazy(() => import('@/pages/memory-accounts').then(m => ({ default: m.MemoryMovePage })))
const MemoryMoveDetailPage = lazy(() => import('@/pages/memory-accounts').then(m => ({ default: m.MemoryMoveDetailPage })))
const MemoryAccountNewPage = lazy(() => import('@/pages/memory-accounts').then(m => ({ default: m.MemoryAccountNewPage })))
const AnalyticsBudgetPage = lazy(() => import('@/pages/analytics-budget').then(m => ({ default: m.AnalyticsBudgetPage })))
const ApprovalPolicyPage = lazy(() => import('@/pages/approval-policy').then(m => ({ default: m.ApprovalPolicyPage })))
const ApprovalRulePage = lazy(() => import('@/pages/approval-rule').then(m => ({ default: m.ApprovalRulePage })))
const CredentialDetailRoutePage = lazy(() => import('@/pages/credential-pages').then(m => ({ default: m.CredentialDetailRoutePage })))
const CredentialPolicyPage = lazy(() => import('@/pages/credential-pages').then(m => ({ default: m.CredentialPolicyPage })))
const OrganizationNewPage = lazy(() => import('@/pages/organization-pages').then(m => ({ default: m.OrganizationNewPage })))
const OrganizationDetailPage = lazy(() => import('@/pages/organization-pages').then(m => ({ default: m.OrganizationDetailPage })))
const SettingsPage = lazy(() => import('@/pages/settings').then(m => ({ default: m.SettingsPage })))
const OrganizationsPage = lazy(() => import('@/pages/organizations').then(m => ({ default: m.OrganizationsPage })))
const ChatPage = lazy(() => import('@/pages/chat').then(m => ({ default: m.ChatPage })))
const AgentsPage = lazy(() => import('@/pages/agents').then(m => ({ default: m.AgentsPage })))
const AgentBuilderPage = lazy(() => import('@/pages/agent-builder').then(m => ({ default: m.AgentBuilderPage })))
const StartFromTemplatePage = lazy(() => import('@/pages/start-from-template').then(m => ({ default: m.StartFromTemplatePage })))
const AgentImportPage = lazy(() => import('@/pages/agent-import').then(m => ({ default: m.AgentImportPage })))
const AgentDetailPage = lazy(() => import('@/pages/agent-detail').then(m => ({ default: m.AgentDetailPage })))
const RunnersPage = lazy(() => import('@/pages/runners').then(m => ({ default: m.RunnersPage })))
const ApprovalsPage = lazy(() => import('@/pages/approvals').then(m => ({ default: m.ApprovalsPage })))
const RunnerDetailPage = lazy(() => import('@/pages/runner-detail').then(m => ({ default: m.RunnerDetailPage })))
const RunnerNewPage = lazy(() => import('@/pages/runner-new').then(m => ({ default: m.RunnerNewPage })))
const EnvironmentNewPage = lazy(() => import('@/pages/environment-new').then(m => ({ default: m.EnvironmentNewPage })))
const EnvironmentDetailPage = lazy(() => import('@/pages/environment-detail').then(m => ({ default: m.EnvironmentDetailPage })))
const WorkspaceDetailPage = lazy(() => import('@/pages/workspace-detail').then(m => ({ default: m.WorkspaceDetailPage })))
const MemoriesPage = lazy(() => import('@/pages/memories').then(m => ({ default: m.MemoriesPage })))
const DocsPage = lazy(() => import('@/pages/docs').then(m => ({ default: m.DocsPage })))
const AcceptInvitePage = lazy(() => import('@/pages/accept-invite').then(m => ({ default: m.AcceptInvitePage })))
const CliLoginPage = lazy(() => import('@/pages/cli-login').then(m => ({ default: m.CliLoginPage })))
const ReferralRedirectPage = lazy(() => import('@/pages/referral-redirect').then(m => ({ default: m.ReferralRedirectPage })))
const NotificationsPage = lazy(() => import('@/pages/notifications').then(m => ({ default: m.NotificationsPage })))
const ShortcutsPage = lazy(() => import('@/pages/shortcuts').then(m => ({ default: m.ShortcutsPage })))
const NotFoundPage = lazy(() => import('@/pages/not-found').then(m => ({ default: m.NotFoundPage })))

// Layout wrapper that mounts once via parent Route + Outlet, so
// useLocation() inside the layout always reflects the *current*
// child route. The previous pattern wrapped every Route's element
// in <DashboardLayout>{<Page/>}</DashboardLayout> and reused the
// same layout instance across pages — useLocation would freeze on
// whichever pathname rendered the layout first, leaving the
// sidebar's active-item highlight stuck on the previous page.
function DashboardLayoutOutlet() {
  return (
    <DashboardLayout>
      <Outlet />
    </DashboardLayout>
  )
}


import { HostedChatPage } from '@/pages/hosted-chat'
import { currentTenantSlug } from '@/lib/tenant-host'

/**
 * The sign-in, sign-up, verify-email and password pages: nobody on them
 * has a session to restore, so asking /auth/profile there only logs a 401
 * in the console of every visitor.
 */
export function isPublicAuthPath(pathname: string): boolean {
  return pathname === '/auth' || pathname.startsWith('/auth/')
}

// The root route's element: app-wide bootstrap, then whichever route matched.
export function AppRoot() {
  const { checkAuth, authChecked } = useAuthStore()
  const { pathname } = useLocation()
  const onPublicAuthPage = isPublicAuthPath(pathname)

  // Resolved once: the host cannot change without a page load.
  const tenantSlug = useMemo(() => currentTenantSlug(), [])

  // Emit a PostHog $pageview on each SPA navigation (capture_pageview is
  // disabled at init, so this is what records client-side route changes).
  // Mounted here because AppRoot is the root route of the data router.
  usePageviews()

  // Tenant hosts are public chat, not the dashboard. checkAuth hits
  // /auth/profile; a 401 there redirects to /auth/login and is exactly
  // the dashboard sign-in the hosted URL must never show.
  //
  // The public auth pages skip it too. It runs once the visitor reaches
  // any other route (the app, an invite, the CLI sign-in), including
  // straight after signing in on /auth/login.
  useEffect(() => {
    if (tenantSlug || onPublicAuthPage || authChecked) return
    checkAuth()
  }, [checkAuth, tenantSlug, onPublicAuthPage, authChecked])

  // A tenant subdomain serves the hosted chat app and nothing else: no
  // dashboard routes, no auth bootstrap, no chance of a stray link
  // landing a member of the public on someone's settings page.
  if (tenantSlug) {
    return <HostedChatPage slug={tenantSlug} />
  }

  return (
    <>
      <Outlet />
      <Toaster />
    </>
  )
}

// The route tree, as data routes for createBrowserRouter (main.tsx) so that
// errorElement works: react-router only honours it on data routes, never on
// a descendant <Routes>. Without it any render error left a white page.
//
// Two error boundaries:
// - the pathless route just inside the dashboard layout catches a page that
//   throws and shows RouteErrorView in the content area, so the sidebar and
//   header survive and navigating away clears it;
// - the root route catches everything else (the layout itself, auth, invite,
//   CLI login) with a full-page RouteErrorView.
export function createAppRoutes() {
  return createRoutesFromElements(
    <Route element={<AppRoot />} errorElement={<RouteErrorView fullPage />}>
      {/* Dashboard routes - protected. Single parent route with
          <DashboardLayoutOutlet /> means the layout mounts ONCE
          and the child route swaps via <Outlet />. useLocation()
          inside the layout reliably reflects the active child. */}
      <Route element={<DashboardLayoutOutlet />}>
        <Route errorElement={<RouteErrorView />}>
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route path="/guide" element={<GuidePage />} />
          <Route path="/gateways" element={<GatewaysPage />} />
          <Route path="/gateways/new" element={<GatewayNewPage />} />
          <Route path="/gateways/:id/edit" element={<GatewayEditPage />} />
          <Route path="/gateways/:id" element={<GatewayDetailPage />} />
          <Route path="/apis" element={<ApisPage />} />
          <Route path="/apis/new" element={<ApiNewPage />} />
          <Route path="/apis/new/sdk" element={<ApiNewSdkPage />} />
          <Route path="/apis/new/http" element={<ApiNewHttpPage />} />
          <Route path="/apis/new/provider/:key" element={<ApiNewProviderPage />} />
          <Route path="/apis/new/:type" element={<ApiNewDescriptionPage />} />
          <Route path="/apis/:id" element={<ApiDetailPage />} />
          <Route path="/apis/:id/edit" element={<ApiEditPage />} />
          <Route path="/apis/:id/import" element={<ApiImportPage />} />
          <Route path="/apis/:id/setup" element={<ApiSetupPage />} />
          <Route path="/tools" element={<ToolsPage />} />
          <Route path="/tools/new" element={<ToolNewPage />} />
          <Route path="/tools/mcp-servers/new" element={<McpServerNewPage />} />
          <Route path="/tools/:id" element={<ToolDetailPage />} />
          <Route path="/tools/:id/publish" element={<ToolPublishPage />} />
          <Route path="/tool-hub" element={<Navigate to="/tools?tab=hub" replace />} />
          <Route path="/agents" element={<AgentsPage />} />
          {/* Apps became channels on the agent; an old link lands on the agents. */}
          <Route path="/agents/new" element={<AgentBuilderPage />} />
          {/* A "Build this" link's end: the person's own draft of the example. */}
          <Route path="/start/:templateId" element={<StartFromTemplatePage />} />
          <Route path="/agents/import" element={<AgentImportPage />} />
          <Route path="/agents/:id" element={<AgentDetailPage />} />
          <Route path="/agents/:id/runs/:runId" element={<AgentDetailPage />} />
          <Route path="/agents/:id/channels/new" element={<AgentChannelNewPage />} />
          <Route path="/agents/:id/schedule" element={<AgentSchedulePage />} />
          <Route path="/agents/:id/always-on" element={<AgentAlwaysOnPage />} />
          <Route path="/agents/:id/channels/settings" element={<AgentPublicSettingsPage />} />
          <Route path="/agents/:id/channels/visitor-data" element={<AgentVisitorDataPage />} />
          <Route path="/agents/:id/channels/:channelId" element={<AgentChannelPage />} />
          <Route path="/agents/:id/channels/:channelId/signing/new" element={<AgentChannelSigningNewPage />} />
          <Route path="/agents/:id/edit" element={<AgentBuilderPage />} />
          <Route path="/runners" element={<RunnersPage />} />
          <Route path="/runners/new" element={<RunnerNewPage />} />
          <Route path="/runners/hosted/new" element={<EnvironmentNewPage />} />
          <Route path="/runners/hosted/:id" element={<EnvironmentDetailPage />} />
          <Route path="/runners/:id" element={<RunnerDetailPage />} />
          <Route path="/runners/:runnerId/workspaces/:id" element={<WorkspaceDetailPage />} />
          <Route path="/approvals" element={<ApprovalsPage />} />
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/models" element={<ModelsPage />} />
          {/* Provider connections bring the models: they live under Models. */}
          <Route path="/models/providers/new" element={<ConnectProviderPage />} />
          <Route path="/models/providers/:id" element={<ProviderPage />} />
          <Route path="/models/hosting/:deploymentId" element={<HostedModelPage />} />
          <Route path="/analytics/budgets/new" element={<AnalyticsBudgetPage />} />
          <Route path="/analytics/budgets/:budgetId/edit" element={<AnalyticsBudgetPage />} />
          <Route path="/analytics/*" element={<AnalyticsPage />} />
          <Route path="/memories" element={<MemoriesPage />} />
          <Route path="/memories/new" element={<MemoryNewPage />} />
          <Route path="/memories/move" element={<MemoryMovePage />} />
          <Route path="/memories/moves/:id" element={<MemoryMoveDetailPage />} />
          <Route path="/memories/accounts/new" element={<MemoryAccountNewPage />} />
          <Route path="/settings/approvals/policies/new" element={<ApprovalPolicyPage />} />
          <Route path="/settings/approvals/policies/:policyId" element={<ApprovalPolicyPage />} />
          <Route path="/settings/approvals/rules/new" element={<ApprovalRulePage />} />
          <Route path="/settings/approvals/rules/:ruleId" element={<ApprovalRulePage />} />
          <Route path="/settings/credential-rules/new" element={<CredentialPolicyPage />} />
          <Route path="/settings/credential-rules/:policyId" element={<CredentialPolicyPage />} />
          <Route path="/settings/*" element={<SettingsPage />} />
          {/* /credentials?connection=<id> is where a sign-in at a service comes back. */}
          <Route path="/credentials" element={<CredentialsPage />} />
          <Route path="/credentials/new" element={<AddCredentialPage />} />
          <Route path="/credentials/:id" element={<CredentialDetailRoutePage />} />
          <Route path="/organizations" element={<OrganizationsPage />} />
          <Route path="/organizations/new" element={<OrganizationNewPage />} />
          <Route path="/organizations/:id" element={<OrganizationDetailPage />} />
          <Route path="/docs" element={<DocsPage />} />
          <Route path="/notifications" element={<NotificationsPage />} />
          <Route path="/shortcuts" element={<ShortcutsPage />} />
          {/* Unknown authed path → a real 404 inside the shell, NOT a
              silent redirect to the dashboard (which read as "my page
              vanished"). Sits inside the DashboardLayout parent route
              so it stays auth-protected: an unauthenticated visitor is
              still bounced to /auth/login by the layout. */}
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>

      {/* Invite accept */}
      <Route path="/invite/accept" element={<AcceptInvitePage />} />

      {/* CLI login (browser-based auth flow for @almyty/auth) */}
      <Route path="/cli-login" element={<CliLoginPage />} />

      {/* Referral share links — public, sets the attribution cookie then lands on register */}
      <Route path="/r/:code" element={<ReferralRedirectPage />} />

      {/* Auth routes */}
      <Route path="/auth/*" element={
        <AuthLayout>
          <Routes>
            <Route path="login" element={<LoginPage />} />
            <Route path="register" element={<RegisterPage />} />
            <Route path="verify-email" element={<VerifyEmailPage />} />
            <Route path="forgot-password" element={<ForgotPasswordPage />} />
            <Route path="reset-password" element={<ResetPasswordPage />} />
            <Route path="sso-error" element={<SsoErrorPage />} />
            <Route path="*" element={<Navigate to="/auth/login" replace />} />
          </Routes>
        </AuthLayout>
      } />

      {/* OAuth consent screen — standalone, self-contained auth handling */}
      <Route path="/oauth/consent" element={<OAuthConsentPage />} />

      {/* Default redirect */}
      <Route path="/" element={<Navigate to="/dashboard" replace />} />
    </Route>,
  )
}
