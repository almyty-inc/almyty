import React, { useEffect } from 'react'
import { useParams, useNavigate, Link, useLocation, useSearchParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Info, KeyRound, Router, Settings, ChevronRight } from 'lucide-react'

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { DETAIL_TITLE_CLASSES } from '@/components/layout/page-header'
import { Badge } from '@/components/ui/badge'
import { ProtocolBadge } from '@/components/ui/protocol-badge'
import { LoadingSpinner } from '@/components/ui/loading-spinner'
import { NotFoundState, QueryError } from '@/components/ui/query-error'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { CopyField } from '@/components/ui/copy-field'
import { useConfirm } from '@/components/ui/confirm-dialog'

import { gatewaysApi } from '@/lib/api'
import { toolsQuery } from '@/lib/list-queries'
import { useOrganizationStore } from '@/store/organization'
import { useNotifications } from '@/store/app'
import { GatewayAccessSection } from '@/components/gateways/detail/gateway-access-section'
import { GatewayConfigurationCard } from '@/components/gateways/detail/gateway-configuration-card'
import { GatewayExposureCard } from '@/components/gateways/detail/gateway-exposure-card'
import { IntegrationsSection } from '@/components/gateways/detail/integrations-section'
import {
  GatewayToolsTab,
  type ScopingPreset,
} from '@/components/gateways/detail/tools-tab'
import { GatewayEventsTab } from '@/components/gateways/detail/events-tab'
import { RequestLogTab } from '@/components/analytics/request-log-tab'
import { ManagedByChannelBanner, useManagedByChannel } from '@/components/gateways/managed-by-channel-banner'
import { getApiErrorMessage, isNotFoundError } from '@/lib/api-error'
import { isToolGatewayType, orgSlugOf } from '@/lib/gateway-connect'
import { ConnectSnippets } from '@/components/gateways/connect-snippets'
import { GatewayStatusSwitch } from '@/components/gateways/detail/gateway-status-switch'
import { pluralized } from '@/lib/utils'

/** The tabs `?tab=` may open. */
export const GATEWAY_TABS = ['tools', 'metrics', 'integrations', 'events'] as const

/** The tab to open: the requested one if it exists here, else the default. */
export function initialGatewayTab(requested: string | null, isSystem: boolean): string {
  const fallback = isSystem ? 'metrics' : 'tools'
  if (!requested || !(GATEWAY_TABS as readonly string[]).includes(requested)) return fallback
  // A system gateway has no tool-scoping tab to open.
  if (isSystem && requested === 'tools') return fallback
  return requested
}
export function GatewayDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const requestedTab = searchParams.get('tab')
  const { currentOrganization } = useOrganizationStore()
  const { success, error: errorNotif, warning } = useNotifications()
  const queryClient = useQueryClient()

  const { confirm, dialog: confirmDialog } = useConfirm()
  // Editing is its own page (/gateways/:id/edit), with the visibility
  // picker. ?edit=1 from older links goes there.
  const wantsEdit = searchParams.get('edit') === '1'
  useEffect(() => {
    if (wantsEdit) navigate(`/gateways/${id}/edit`, { replace: true })
  }, [wantsEdit, id, navigate])
  // The first API key the backend minted with this gateway, handed over
  // by the create page. It is shown once and never fetched again.
  const location = useLocation()
  const initialApiKey = (location.state as { initialApiKey?: string } | null)?.initialApiKey

  const { data: gatewayData, isLoading, isError, error: gatewayError, refetch: refetchGateway } = useQuery({
    queryKey: ['gateway', id],
    queryFn: () => gatewaysApi.getById(id!),
    enabled: !!id,
    // Asking again for a gateway that is not there gets the same answer.
    retry: (count, err) => !isNotFoundError(err) && count < 1,
  })

  // The agent channel this gateway answers for, if any: its settings live there.
  const managedBy = useManagedByChannel(id)

  useEffect(() => {
    const name = (gatewayData as any)?.name
    document.title = name ? `${name} | almyty` : 'Gateway | almyty'
    return () => { document.title = 'almyty' }
  }, [gatewayData])

  const { data: gatewayToolsData, isLoading: isLoadingGatewayTools } = useQuery({
    queryKey: ['gateway-tools', id],
    queryFn: () => gatewaysApi.getTools(id!),
    enabled: !!id,
  })

  const { data: allToolsPage, isLoading: isLoadingAllTools } = useQuery({
    ...toolsQuery(currentOrganization?.id),
    enabled: !!currentOrganization,
  })

  const assignToolMutation = useMutation({
    mutationFn: ({ toolId }: { toolId: string }) =>
      gatewaysApi.assignTool(id!, toolId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['gateway-tools', id] })
      await queryClient.invalidateQueries({ queryKey: ['gateway', id] })
      await queryClient.invalidateQueries({ queryKey: ['gateways'] })
      success('Tool assigned', 'Tool has been assigned to the gateway successfully.')
    },
    onError: (err: any) => {
      errorNotif('Failed to assign tool', getApiErrorMessage(err, 'Please try again.'))
    },
  })

  const removeToolMutation = useMutation({
    mutationFn: ({ toolId }: { toolId: string }) =>
      gatewaysApi.removeTool(id!, toolId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['gateway-tools', id] })
      await queryClient.invalidateQueries({ queryKey: ['gateway', id] })
      await queryClient.invalidateQueries({ queryKey: ['gateways'] })
      success('Tool removed', 'Tool has been removed from the gateway successfully.')
    },
    onError: (err: any) => {
      errorNotif('Failed to remove tool', getApiErrorMessage(err, 'Please try again.'))
    },
  })

  const bulkAssignToolsMutation = useMutation({
    mutationFn: ({ toolIds }: { toolIds: string[] }) =>
      gatewaysApi.bulkAssignTools(id!, toolIds),
    /*
      Report what actually attached.

      The endpoint answers 200 with `{ associated, skipped }` and skips
      every tool that is not active -- which, right after a schema
      import, is every tool. This handler ignored `skipped` and fired
      "Tools have been assigned to the gateway successfully" over a
      gateway that had just been given nothing. A user could not even
      suspect the draft problem, because the product told them it had
      worked.
    */
    onSuccess: async (result: any) => {
      await queryClient.invalidateQueries({ queryKey: ['gateway-tools', id] })
      await queryClient.invalidateQueries({ queryKey: ['gateway', id] })
      await queryClient.invalidateQueries({ queryKey: ['gateways'] })

      const assigned: any[] = result?.associated ?? []
      const skipped: Array<{ toolId: string; reason: string }> = result?.skipped ?? []

      if (skipped.length === 0) {
        success(
          'Tools assigned',
          `${pluralized(assigned.length, 'tool')} assigned to the gateway.`,
        )
        return
      }

      // One sentence for the reason people will actually hit, rather than
      // a list of identical lines: the reasons are per-tool but they
      // repeat.
      const reasons = [...new Set(skipped.map((s) => s.reason))]
      const detail =
        `${skipped.length} of ${assigned.length + skipped.length} could not be assigned. ` +
        reasons.slice(0, 2).join(' ')

      if (assigned.length === 0) {
        errorNotif('No tools were assigned', detail)
      } else {
        warning(`${assigned.length} of ${pluralized(assigned.length + skipped.length, 'tool')} assigned`, detail)
      }
    },
    onError: (err: any) => {
      errorNotif('Failed to assign tools', getApiErrorMessage(err, 'Please try again.'))
    },
  })

  const removeAllToolsMutation = useMutation({
    mutationFn: () => gatewaysApi.removeAllTools(id!),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['gateway-tools', id] })
      await queryClient.invalidateQueries({ queryKey: ['gateway', id] })
      await queryClient.invalidateQueries({ queryKey: ['gateways'] })
      success('All tools removed', 'All tools have been removed from the gateway.')
    },
    onError: (err: any) => {
      errorNotif('Failed to remove tools', getApiErrorMessage(err, 'Please try again.'))
    },
  })

  const gateway = gatewayData

  const updateToolConfigMutation = useMutation({
    mutationFn: ({ gatewayToolId, data }: { gatewayToolId: string; data: any }) =>
      gatewaysApi.updateToolConfig(id!, gatewayToolId, data),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['gateway-tools', id] })
      success('Security policy updated', 'Tool security policy has been saved.')
    },
    onError: (err: any) => {
      errorNotif('Failed to update security policy', getApiErrorMessage(err, 'Please try again.'))
    },
  })

  const gatewayToolsRaw = gatewayToolsData?.gatewayTools || gatewayToolsData?.tools || gatewayToolsData || []
  const gatewayTools = Array.isArray(gatewayToolsRaw) ? gatewayToolsRaw : []

  const allTools = allToolsPage?.items ?? []

  const applyScopingPreset = (preset: ScopingPreset) => {
    // Special case: 'none' should remove all tools
    if (preset === 'none') {
      removeAllToolsMutation.mutate()
      return
    }

    let toolsToAssign: string[] = []

    switch (preset) {
      case 'read-only':
        toolsToAssign = allTools
          .filter((tool: any) => tool.method === 'GET' || tool.name?.toLowerCase().includes('get'))
          .map((tool: any) => tool.id)
        break
      case 'admin':
        toolsToAssign = allTools
          .filter((tool: any) =>
            tool.name?.toLowerCase().includes('admin') ||
            tool.name?.toLowerCase().includes('delete') ||
            tool.name?.toLowerCase().includes('update')
          )
          .map((tool: any) => tool.id)
        break
      case 'public':
        toolsToAssign = allTools
          .filter((tool: any) =>
            !tool.name?.toLowerCase().includes('delete') &&
            !tool.name?.toLowerCase().includes('admin')
          )
          .map((tool: any) => tool.id)
        break
      case 'all':
        toolsToAssign = allTools.map((tool: any) => tool.id)
        break
    }

    bulkAssignToolsMutation.mutate({ toolIds: toolsToAssign })
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-96">
        <LoadingSpinner size="lg" />
      </div>
    )
  }

  // An unknown id is not a failure "Try again" can fix: say it is not
  // there and offer the way back.
  if ((isError && isNotFoundError(gatewayError)) || (!isError && !gatewayData)) {
    return <NotFoundState thing="gateway" backTo="/gateways" backLabel="Back to gateways" />
  }

  if (isError) {
    return (
      <div className="flex items-center justify-center h-96">
        <QueryError
          error={gatewayError}
          onRetry={() => refetchGateway()}
          title="Couldn't load gateway"
        />
      </div>
    )
  }

  // A tool gateway serves its tools over one protocol: its setup per client
  // shows up top.
  const isToolGateway = !gateway.isSystem && ['mcp', 'utcp', 'skills'].includes(gateway.type)
  const orgSlug = orgSlugOf(currentOrganization)
  // What the create page could not attach, handed over with the key.
  const skippedTools: Array<{ toolId: string; reason: string }> =
    (location.state as { sharedTools?: { skipped?: Array<{ toolId: string; reason: string }> } } | null)?.sharedTools?.skipped ?? []

  const toolsTab = (
    <GatewayToolsTab
      gatewayTools={gatewayTools}
      allTools={allTools}
      isLoadingGatewayTools={isLoadingGatewayTools}
      isLoadingAllTools={isLoadingAllTools}
      bulkAssignPending={bulkAssignToolsMutation.isPending}
      assignPending={assignToolMutation.isPending}
      removePending={removeToolMutation.isPending}
      onApplyPreset={applyScopingPreset}
      onRequestRemoveAll={async () => {
        const ok = await confirm({
          title: 'Remove all tools from this gateway?',
          description: 'This will remove all tools from the gateway. The gateway will not be able to serve any requests until tools are assigned again.',
          confirmLabel: 'Remove all tools',
          destructive: true,
        })
        if (ok) applyScopingPreset('none')
      }}
      onAssign={(toolId) => assignToolMutation.mutate({ toolId })}
      onRemove={(toolId) => removeToolMutation.mutate({ toolId })}
      securitySaving={updateToolConfigMutation.isPending}
      onSaveSecurity={(target) =>
        updateToolConfigMutation.mutateAsync({
          gatewayToolId: target.gatewayToolId,
          data: { securityPolicy: target.policy },
        })
      }
    />
  )

  const metricsCard = (
    <Card>
      <CardHeader>
        <CardTitle>Performance metrics</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <div className="text-2xl font-bold">{gateway.totalRequests || 0}</div>
              <div className="text-sm text-muted-foreground">Total requests</div>
            </div>
            <div>
              <div className="text-2xl font-bold text-green-600">
                {gateway.successfulRequests || 0}
              </div>
              <div className="text-sm text-muted-foreground">Successful</div>
            </div>
            <div>
              <div className="text-2xl font-bold text-red-600">
                {gateway.failedRequests || 0}
              </div>
              <div className="text-sm text-muted-foreground">Failed</div>
            </div>
            <div>
              <div className="text-2xl font-bold">{gatewayTools.length}</div>
              <div className="text-sm text-muted-foreground">Assigned tools</div>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  )

  return (
    <div className="space-y-8">
      {/* Breadcrumbs */}
      <div className="flex items-center gap-1 text-sm text-muted-foreground">
        <Link to="/gateways" className="hover:text-foreground">Gateways</Link>
        <ChevronRight className="h-3 w-3" />
        <span className="text-foreground">{gateway.name}</span>
      </div>

      {/* Header — wraps on narrow viewports so the actions don't
          run off the right edge on mobile */}
      <div className="flex flex-wrap items-center justify-between gap-y-3">
        <div className="flex items-center space-x-4 min-w-0">
          <Button variant="outline" size="sm" onClick={() => navigate('/gateways')}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className="flex items-center space-x-3">
            <div className="w-12 h-12 bg-primary/10 rounded-lg flex items-center justify-center">
              <Router className="h-6 w-6 text-primary" />
            </div>
            <div>
              <h1 className={DETAIL_TITLE_CLASSES}>{gateway.name}</h1>
              <p className="text-muted-foreground">{gateway.description || 'API Gateway'}</p>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => navigate(`/gateways/${id}/edit`)}>
            <Settings className="h-4 w-4 mr-2" />
            Edit gateway
          </Button>
          {!gateway.isSystem && <GatewayStatusSwitch gateway={gateway} />}
          {gateway.type && <ProtocolBadge protocol={gateway.type} />}
          {gateway.isSystem && (
            <Badge variant="info">System</Badge>
          )}
        </div>
      </div>

      {initialApiKey && (!isToolGateway || gateway.accessScope === 'external_protected') && (
        <div
          data-testid="initial-api-key"
          className="space-y-3 rounded-lg border border-amber-400/60 bg-amber-50 p-4 dark:bg-amber-950/30"
        >
          <p className="flex items-center gap-2 font-medium">
            <KeyRound className="h-4 w-4" aria-hidden="true" />
            {isToolGateway ? 'Your access key' : "Your gateway's first API key"}
          </p>
          <CopyField value={initialApiKey} label={isToolGateway ? 'Access key' : 'API key'} />
          <p className="text-sm text-amber-800 dark:text-amber-300">
            Copy it now. You won't see it again: once you leave this page, only its first characters are shown.
          </p>
        </div>
      )}

      {skippedTools.length > 0 && (
        <div data-testid="shared-tools-skipped" className="space-y-1 rounded-lg border border-amber-400/60 bg-amber-50 p-4 text-sm dark:bg-amber-950/30">
          <p className="font-medium">
            {skippedTools.length} tool{skippedTools.length === 1 ? " wasn't" : "s weren't"} added
          </p>
          <ul className="list-inside list-disc text-amber-800 dark:text-amber-300">
            {[...new Set(skippedTools.map((s) => s.reason))].slice(0, 3).map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      )}

      {isToolGateway && <ConnectSnippets gateway={gateway} orgSlug={orgSlug} accessKey={initialApiKey} />}

      {/*
        Webhook registration failed and nothing said so.

        Telling a platform where to deliver inbound messages happens
        fire-and-forget after the gateway is saved, so a rejected
        setWebhook -- bad token, unreachable PUBLIC_API_URL -- left the
        gateway reading "Active" while no message could ever arrive. The
        failure was recorded on the gateway and read by nothing.
      */}
      {['failed', 'skipped'].includes((gateway as any)?.metadata?.webhookRegistration?.status) && (
        <div
          data-testid="webhook-registration-failed"
          className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 p-4"
        >
          <Info className="h-5 w-5 text-destructive mt-0.5 shrink-0" />
          <div>
            <p className="font-medium text-destructive">This channel is not receiving messages</p>
            <p className="text-sm text-destructive/90">
              {(gateway as any).metadata.webhookRegistration.error ||
                'The platform rejected the webhook registration.'}{' '}
              Fix the credential below and save again to retry.
            </p>
          </div>
        </div>
      )}

      {/* System gateway banner */}
      {gateway.isSystem && (
        <div className="flex items-start gap-3 rounded-lg border border-info-border bg-info-subtle p-4">
          <Info className="h-5 w-5 text-info mt-0.5 shrink-0" />
          <div>
            <p className="font-medium text-foreground">This is a system gateway</p>
            <p className="text-sm text-info">
              It provides almyty platform management tools. The endpoint, tools, and deletion are managed automatically.
            </p>
          </div>
        </div>
      )}

      {/* An agent's channel: configured on the agent, linked from here. */}
      {managedBy && <ManagedByChannelBanner managedBy={managedBy} />}

      {/* Gateway Configuration — type-specific */}
      <GatewayConfigurationCard
        gateway={gateway}
        orgSlug={currentOrganization?.slug || currentOrganization?.name?.toLowerCase().replace(/\s+/g, '-') || 'org'}
        onCopySuccess={success}
        onCopyError={errorNotif}
      />

      {/* How apps see the tools: every tool, or search and scripts (code mode) */}
      {['mcp', 'utcp', 'skills'].includes(gateway.type) && !managedBy && <GatewayExposureCard gateway={gateway} />}

      {['mcp', 'utcp', 'skills'].includes(gateway.type) && !gateway.isSystem && !managedBy && (
        <GatewayAccessSection gateway={gateway} />
      )}

      {/* Main Content. `?tab=` opens a tab directly: the guide's "connect a
          client" step lands on Integrations, where the command is. */}
      <Tabs defaultValue={initialGatewayTab(requestedTab, !!gateway.isSystem)} className="space-y-4">
        <TabsList>
          {!gateway.isSystem && (
            // The tools this gateway exposes. Not "of N": the org's whole catalogue is not what it could expose.
            <TabsTrigger value="tools">Tool scoping ({gatewayTools.length})</TabsTrigger>
          )}
          <TabsTrigger value="metrics">Metrics</TabsTrigger>
          <TabsTrigger value="integrations">Integrations</TabsTrigger>
          <TabsTrigger value="events">Events</TabsTrigger>
        </TabsList>

        {!gateway.isSystem && (
        <TabsContent value="tools" className="space-y-6">
          {toolsTab}
        </TabsContent>
        )}

        <TabsContent value="metrics" className="space-y-4">
          {metricsCard}
        </TabsContent>

        <TabsContent value="integrations" className="space-y-6">
          <IntegrationsSection gatewayId={id!} gateway={gateway} orgSlug={orgSlug} />
        </TabsContent>

        <TabsContent value="events" className="space-y-4">
          {/* A tool gateway's events are the requests clients make to it;
              channel events (webhooks in, replies out) belong to channel
              gateways only, so for MCP, UTCP and Skills the tab was empty. */}
          {isToolGatewayType(gateway.type) ? (
            <RequestLogTab gatewayId={id!} />
          ) : (
            <GatewayEventsTab gatewayId={id!} />
          )}
        </TabsContent>
      </Tabs>

      {confirmDialog}

    </div>
  )
}
