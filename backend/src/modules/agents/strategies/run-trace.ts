import { AgentExecution } from '../../../entities/agent-execution.entity';
import type { AgentRun } from '../../../entities/agent-run.entity';
import { ourHop, providerHop, summariseTrace, type RouteHop } from './route-trace';
import { centsIn, spentCosts } from '../../../common/money';

/**
 * A run's trace, read from what the run already recorded.
 *
 * The hop model existed with nothing producing hops, so no run could show
 * where its request went. It needs no new collection either: a node result
 * already carries which model answered, what was tried before it, what
 * the policy rejected, and the timings. This assembles that.
 *
 * The honesty rules of the hop model are the reason to go through it
 * rather than shaping JSON here: a provider-side hop is opaque rather
 * than zero-cost, and a served model that differs from the requested one
 * is flagged instead of smoothed.
 */
export interface RunTrace {
  executionId: string;
  strategyKey?: string;
  strategyChosenBy?: string;
  strategyFallbackReason?: string;
  steps: Array<{
    nodeId: string;
    type?: string;
    startedAt?: number;
    completedAt?: number;
    durationMs?: number;
    error?: string;
    hops: RouteHop[];
  }>;
  summary: ReturnType<typeof summariseTrace>;
}

/** A step's cost in cents of USD when it spent in USD alone (or nothing); undefined, opaque, when it spent in any other currency. */
export function usdOnlyCents(result: { cost?: number | null; costs?: Record<string, number> | null } | null | undefined): number | undefined {
  if (!result || (typeof result.cost !== 'number' && !result.costs)) return undefined;
  const costs = spentCosts(result);
  if (Object.keys(costs).some((c) => c !== 'USD')) return undefined;
  return centsIn(costs, 'USD');
}

export function traceFor(execution: Pick<AgentExecution, 'id' | 'nodeResults' | 'metadata'>): RunTrace {
  const steps: RunTrace['steps'] = [];
  const allHops: RouteHop[] = [];

  for (const [nodeId, raw] of Object.entries(execution.nodeResults ?? {})) {
    const result = raw as any;
    const hops: RouteHop[] = [];
    const routing = result?.routing;

    if (routing?.modelId) {
      // What our routing decided, and what it passed over. Cost is ours
      // to know here, so it is given rather than left opaque.
      hops.push(
        ourHop({
          layer: 'routing',
          decidedBy: routing.rationale ? 'routing policy' : 'pinned model',
          chosen: routing.vendorModelId ?? routing.modelId,
          alternatives: [
            ...((routing.tried ?? []) as Array<{ modelId: string }>).map((t) => t.modelId),
            ...((routing.rejected ?? []) as Array<{ modelId: string }>).map((r) => r.modelId),
          ],
          reason: routing.rationale ?? 'chosen directly',
          latencyMs: result.executionTime,
          // Cents of USD only when the step spent in USD alone. A step priced
          // in another currency is opaque here, never "$0, known": nothing
          // converts it (docs/design/layers.md, cross-cutting rule).
          costEstimateCents: usdOnlyCents(result),
        }),
      );

      // The provider's own hop. What it did inside is not ours to price,
      // and an invented number would be worse than an admitted gap.
      hops.push(
        providerHop({
          layer: 'provider',
          decidedBy: routing.providerId ?? 'provider',
          chosen: routing.vendorModelId ?? routing.modelId,
          reason: 'served the call',
          requestedModel: routing.vendorModelId,
          servedModel: routing.servedModel ?? routing.vendorModelId,
        }),
      );
    }

    // A node that failed every candidate has no attribution, so its hops
    // are the attempts themselves — otherwise the trace goes quiet
    // exactly where someone is looking.
    for (const tried of (result?.triedModels ?? []) as Array<{ modelId: string; reason?: string }>) {
      hops.push(
        ourHop({
          layer: 'routing',
          decidedBy: 'routing policy',
          chosen: tried.modelId,
          reason: tried.reason ?? 'failed',
          costEstimateCents: undefined,
        }),
      );
    }

    steps.push({
      nodeId,
      type: result?.node?.type,
      startedAt: result?.startedAt,
      completedAt: result?.completedAt,
      durationMs: result?.executionTime,
      ...(result?.error ? { error: String(result.error) } : {}),
      hops,
    });
    allHops.push(...hops);
  }

  // Ordered by when they ran, so the timeline reads as the run happened
  // rather than as however the object was keyed.
  steps.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));

  const metadata = (execution.metadata ?? {}) as Record<string, any>;
  return {
    executionId: execution.id,
    ...(metadata.strategyKey ? { strategyKey: metadata.strategyKey } : {}),
    ...(metadata.strategyChosenBy ? { strategyChosenBy: metadata.strategyChosenBy } : {}),
    ...(metadata.strategyFallbackReason ? { strategyFallbackReason: metadata.strategyFallbackReason } : {}),
    steps,
    summary: summariseTrace(allHops),
  };
}

/**
 * An autonomous run's trace. Its model calls are steps rather than node
 * results, and each step records the routing of the call it made
 * (`output.routing`), so the same hop rules apply to them. Steps are named
 * by their order and the role that made them.
 */
export function traceForRun(
  run: Pick<AgentRun, 'id' | 'steps' | 'metadata'>,
): RunTrace {
  const nodeResults: Record<string, any> = {};
  (run.steps ?? []).forEach((step: any, idx: number) => {
    const at = step?.timestamp ? Date.parse(step.timestamp) : NaN;
    const role = step?.role?.name ? ` (${step.role.name})` : '';
    nodeResults[`step ${idx + 1}${role}`] = {
      routing: step?.output?.routing,
      executionTime: step?.duration,
      cost: step?.cost,
      node: { type: step?.type },
      ...(Number.isFinite(at) ? { startedAt: at, completedAt: at } : {}),
      ...(step?.error ? { error: step.error } : {}),
    };
  });
  return traceFor({ id: run.id, nodeResults, metadata: (run.metadata ?? {}) as any });
}
