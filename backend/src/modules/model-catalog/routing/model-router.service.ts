import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { Model } from '../../../entities/model.entity';
import { ModelDeployment } from '../../../entities/model-deployment.entity';
import { LlmProvider, LlmProviderStatus } from '../../../entities/llm-provider.entity';
import { AuditAction, AuditResource } from '../../../entities/audit-log.entity';
import { AuditLogService } from '../../audit-log/audit-log.service';
import { CredentialRefResolver } from '../../credentials/credential-ref.resolver';
import { RouteCandidate, RoutingPolicy, selectCandidates } from './model-router';
import { getRequestContext } from '../../../common/request-context';
import { providerUsableByUser } from '../../llm-providers/private-provider';
import { type ActingAs, asPrincipal } from '../../../common/authorization/execution-access.service';
import { AccessPolicyService } from '../../../common/authorization/access-policy.service';
import { assertModelAllowed, providerAllowsModel } from '../../llm-providers/allowed-models';
import { GONE_REASONS, MODEL_CHANGE_LISTENER, type ModelChangeListener } from '../notices/model-change';
import { noCreditsError, withdrawCheckedCard } from '../readiness';
import { outOfCreditsAt } from '../../llm-providers/model-errors';
import { organizationCurrencyOf } from '../../agents/run-limits';

/** Why a plan leaves out a model: its connection's owner unticked it. */
function notAllowedReason(connectionName: string): string {
  return `not allowed on the connection "${connectionName}"`;
}

/** Weight of a new sample in the p50 average. */
const LATENCY_P50_ALPHA = 0.2;
/** How fast p95 follows a faster sample (a slower one is taken at once). */
const LATENCY_P95_DECAY = 0.1;
/** At most one latency write per card per minute. */
const LATENCY_WRITE_INTERVAL_MS = 60_000;
/** In-memory state is pruned past this many cards, dropping those idle for an hour. */
const LATENCY_STATE_CAP = 5000;
const LATENCY_STATE_TTL_MS = 3_600_000;
/** A stored provider id; a transient endpoint provider's id is endpoint:<card id>. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface LatencyState {
  p50: number;
  p95: number;
  lastWriteAt: number;
}
/** What a run records about the card that answered, and the ones it walked past. */
export interface RouteAttribution {
  modelId: string;
  modelVersionId: string | null;
  vendorModelId: string;
  providerId: string | null;
  rationale: string;
  /** 1-based position of the answering candidate in the plan. */
  attempt: number;
  /** Candidates tried before this one, with why each was skipped. */
  tried: Array<{ modelId: string; reason: string }>;
  /** Cards the policy filtered out before any call was made. */
  rejected: Array<{ modelId: string; reason: string }>;
}

export interface ResolvedCandidate extends RouteCandidate {
  card: Model;
  /** A stored provider row (secrets included) or a transient one built from the card's endpoint. */
  provider: LlmProvider;
}

export interface RoutePlan {
  candidates: ResolvedCandidate[];
  rejected: Array<{ modelId: string; reason: string }>;
}

/** The same blended figure the cheapest objective ranks on, or null when unpriced. */
function blendedPrice(card: Model): number | null {
  const p = card.effectivePricing();
  if (!p) return null;
  return p.inPerMTok * 0.75 + p.outPerMTok * 0.25;
}

export class NoRouteError extends Error {
  readonly code = 'NO_ROUTE';
  constructor(readonly rejected: Array<{ modelId: string; reason: string }>) {
    super(
      rejected.length === 0
        ? 'No models are registered for this organization'
        : `No registered model satisfies the routing policy (${rejected.length} rejected)`,
    );
    this.name = 'NoRouteError';
  }
}

/**
 * Turns an org's catalog plus a policy into an ordered list of callable
 * providers. Selection itself is pure (model-router.ts); this service adds
 * the data access, provider resolution and the audit trail.
 */
@Injectable()
export class ModelRouterService {
  private readonly logger = new Logger(ModelRouterService.name);
  /** Per card id: the running latency estimate and when it last reached the database. */
  private readonly latency = new Map<string, LatencyState>();

  constructor(
    @InjectRepository(Model) private readonly models: Repository<Model>,
    @InjectRepository(LlmProvider) private readonly providers: Repository<LlmProvider>,
    @InjectRepository(ModelDeployment) private readonly deployments: Repository<ModelDeployment>,
    @Optional() private readonly auditLog?: AuditLogService,
    @Optional() private readonly credentialRefs?: CredentialRefResolver,
    @Optional() private readonly accessPolicy?: AccessPolicyService,
    // Who hears when a model goes away (notices/).
    @Optional() @Inject(MODEL_CHANGE_LISTENER) private readonly changes?: ModelChangeListener,
  ) {}

  async plan(organizationId: string, policy: RoutingPolicy = {}, principal?: ActingAs): Promise<RoutePlan> {
    const cards = await this.models.find({ where: { organizationId }, order: { createdAt: 'ASC' } });
    // A model its connection hides is out before anything is ranked, so a
    // pin or a fallback entry naming that model id finds the copy another
    // connection allows instead of stopping at the hidden one.
    const hidden = await this.hiddenByConnection(organizationId, cards);
    // Ranked and limited in the organization's currency unless the policy names one.
    const currency = policy.currency ?? (await organizationCurrencyOf(this.models.manager, organizationId));
    const { candidates, rejected } = selectCandidates(cards.filter((c) => !hidden.has(c.id)), { ...policy, currency });
    for (const [modelId, reason] of hidden) rejected.push({ modelId, reason });
    const resolved: ResolvedCandidate[] = [];
    for (const c of candidates) {
      const card = cards.find((k) => k.id === c.modelId)!;
      const provider = await this.providerFor(card, principal);
      if (!provider) {
        rejected.push({ modelId: card.id, reason: 'no callable provider' });
        continue;
      }
      // The row as it is now; the list above was read a moment earlier.
      if (!providerAllowsModel(provider, card.vendorModelId)) {
        rejected.push({ modelId: card.id, reason: notAllowedReason(provider.name) });
        continue;
      }
      if (!provider.isHealthy || provider.status !== LlmProviderStatus.ACTIVE) {
        rejected.push({ modelId: card.id, reason: `provider ${provider.name} is ${provider.isHealthy ? provider.status : 'unhealthy'}` });
        continue;
      }
      resolved.push({ ...c, card, provider });
    }
    return { candidates: resolved, rejected };
  }
  /**
   * The same plan, shaped for a human and carrying no secrets.
   *
   * `plan()` returns resolved providers because the runner needs them to
   * make a call. A preview must never hand a provider row to an HTTP
   * response: those carry credentials. This returns only what a person
   * needs to understand the decision, which is also all the policy editor
   * renders.
   */
  async preview(
    organizationId: string,
    policy: RoutingPolicy = {},
    principal?: ActingAs,
  ): Promise<{
    candidates: Array<{ modelId: string; name: string; vendorModelId: string; providerType: string | null; rationale: string; blendedPricePerMTok: number | null; blendedPriceCurrency: string | null; privacyTier: string; region: string | null }>;
    rejected: Array<{ modelId: string; reason: string }>;
  }> {
    const plan = await this.plan(organizationId, policy, principal);
    return {
      candidates: plan.candidates.map((c) => ({
        modelId: c.modelId,
        name: c.card.name,
        vendorModelId: c.vendorModelId,
        providerType: c.card.providerType ?? null,
        rationale: c.rationale,
        blendedPricePerMTok: blendedPrice(c.card),
        // The currency that price is in; prices in different currencies are not comparable.
        blendedPriceCurrency: c.card.effectivePricing()?.currency ?? null,
        privacyTier: c.card.privacyTier,
        region: c.card.region ?? null,
      })),
      rejected: plan.rejected,
    };
  }

  /**
   * The provider for one named model. A lookup, deliberately not a plan.
   *
   * A filled role names a concrete model, so asking the router to "choose"
   * between one candidate would still be routing, and a pinned role must
   * never route. This resolves the card to something callable and nothing
   * more. See docs/design/layers.md, L4.
   */
  async providerForModelId(
    organizationId: string,
    modelId: string,
    principal?: ActingAs,
  ): Promise<{ card: Model; provider: LlmProvider }> {
    const card = await this.models.findOne({ where: { id: modelId, organizationId } });
    if (!card) throw new Error(`Model ${modelId} is not in this organization's catalog`);
    const provider = await this.providerFor(card, principal);
    if (!provider) throw new Error(`Model ${card.name} has no callable provider`);
    // A role pinned to a model its connection hides is refused, not rerouted.
    assertModelAllowed(provider, card.vendorModelId);
    return { card, provider };
  }

  /**
   * Cards whose connection hides them, with the reason a plan gives. Each
   * card also gets `allowed` stamped, so `isSelectable()` agrees.
   */
  private async hiddenByConnection(organizationId: string, cards: Model[]): Promise<Map<string, string>> {
    const ids = [...new Set(cards.map((c) => c.providerId).filter((id): id is string => !!id))];
    const out = new Map<string, string>();
    if (ids.length === 0) return out;
    const rows = await this.providers.find({ where: { organizationId, id: In(ids) }, select: { id: true, name: true, allowNewModels: true, hiddenModels: true, allowedModels: true }, loadEagerRelations: false });
    const byId = new Map(rows.map((p) => [p.id, p]));
    for (const card of cards) {
      const provider = card.providerId ? byId.get(card.providerId) : undefined;
      card.allowed = providerAllowsModel(provider, card.vendorModelId);
      if (!card.allowed && provider) out.set(card.id, notAllowedReason(provider.name));
    }
    return out;
  }

  /**
   * The stored provider a card is called through. Endpoint-backed cards
   * carry one too (written when the deployment reached ready, or when the
   * endpoint was registered), so there is no transient provider: a card
   * without a usable row is simply not a candidate. Failing closed is
   * deliberate, an endpoint whose credential no longer resolves must not
   * be called unauthenticated.
   */
  async providerFor(card: Model, principal?: ActingAs): Promise<LlmProvider | null> {
    if (!card.providerId) return null;
    const provider = await this.providers.findOne({ where: { id: card.providerId, organizationId: card.organizationId } });
    if (!provider) return null;
    // Another user's private provider is never a candidate, nor a team
    // provider for a principal outside its team; a call attributed to
    // nobody gets organization-wide providers only. The principal is the
    // run's own (a gateway run keeps its gateway's scope), never re-derived.
    const acting = asPrincipal(principal);
    if (!(await providerUsableByUser(this.accessPolicy, provider, acting))) return null;
    if (this.credentialRefs && provider.credentialId) {
      // The row references a connection: it must still resolve for this
      // caller, or the candidate drops out of the plan.
      const resolved = await this.credentialRefs.tryResolve(provider.organizationId, provider.credentialId, {
        principal: acting,
        context: { purpose: 'llm_call', resourceType: 'model', resourceId: card.id },
      });
      if (!resolved) return null;
      provider.credential = resolved.credential;
    }
    return provider;
  }

  /**
   * Learn latency from real traffic. p50 is an exponential moving average
   * of response times; p95 jumps to a slower sample at once and decays
   * toward faster ones slowly. State lives in memory per card, seeded
   * from the stored value after a restart, and is written to the card at
   * most once a minute. Never rejects; a failed write is logged.
   */
  async recordLatency(card: Pick<Model, 'id' | 'measuredLatencyMs'>, responseTimeMs: number, now = Date.now()): Promise<void> {
    if (!Number.isFinite(responseTimeMs) || responseTimeMs <= 0) return;
    let state = this.latency.get(card.id);
    if (!state) {
      const seed = card.measuredLatencyMs;
      const seeded = !!seed && Number.isFinite(seed.p50);
      state = seeded
        ? { p50: seed!.p50, p95: Number.isFinite(seed!.p95) ? seed!.p95 : seed!.p50, lastWriteAt: 0 }
        : { p50: responseTimeMs, p95: responseTimeMs, lastWriteAt: 0 };
      this.latency.set(card.id, state);
      if (!seeded) return this.flushLatency(card, state, now);
    }
    state.p50 += (responseTimeMs - state.p50) * LATENCY_P50_ALPHA;
    state.p95 = responseTimeMs >= state.p95 ? responseTimeMs : state.p95 + (responseTimeMs - state.p95) * LATENCY_P95_DECAY;
    if (now - state.lastWriteAt < LATENCY_WRITE_INTERVAL_MS) return;
    return this.flushLatency(card, state, now);
  }

  private async flushLatency(card: Pick<Model, 'id' | 'measuredLatencyMs'>, state: LatencyState, now: number): Promise<void> {
    state.lastWriteAt = now;
    if (this.latency.size > LATENCY_STATE_CAP) {
      for (const [id, s] of this.latency) if (now - s.lastWriteAt > LATENCY_STATE_TTL_MS) this.latency.delete(id);
    }
    const measuredLatencyMs = { p50: Math.round(state.p50), p95: Math.round(state.p95), updatedAt: new Date(now).toISOString() };
    card.measuredLatencyMs = measuredLatencyMs;
    try {
      await this.models.update({ id: card.id }, { measuredLatencyMs });
    } catch (err: any) {
      this.logger.warn(`latency write for card ${card.id} failed: ${err?.message ?? err}`);
    }
  }

  /**
   * Fire-and-forget audit row: which card answered, why, and what it
   * cost.
   *
   * The row used to carry a model and a rationale but no cost, no
   * tokens, no run and no node — while `audit_logs` has had a `cost`
   * column all along that this writer left null. So the one table that
   * records a per-call model decision could not answer "spend by model
   * last week", and a routed call could not be tied back to the run that
   * made it. `runId`/`nodeId` come from the correlation scope rather than
   * from a parameter: the engine opens that scope around the run and
   * around each node, so this is correct at every call site instead of
   * at the ones someone remembered to thread.
   */
  recordRoute(
    organizationId: string,
    attribution: RouteAttribution,
    context?: {
      userId?: string;
      conversationId?: string;
      cost?: number;
      tokens?: number;
      runId?: string;
      nodeId?: string;
    },
  ): void {
    if (!this.auditLog) return;
    const scope = getRequestContext();
    const runId = context?.runId ?? scope?.runId ?? undefined;
    const nodeId = context?.nodeId ?? scope?.nodeId ?? undefined;
    void this.auditLog
      .log({
        organizationId,
        userId: context?.userId,
        action: AuditAction.MODEL_ROUTED,
        resourceType: AuditResource.MODEL,
        resourceId: attribution.modelId,
        resourceName: attribution.vendorModelId,
        // The dedicated column, so spend-by-model is a SUM and not a
        // json extraction.
        ...(typeof context?.cost === 'number' ? { cost: context.cost } : {}),
        details: {
          modelVersionId: attribution.modelVersionId,
          providerId: attribution.providerId,
          rationale: attribution.rationale,
          attempt: attribution.attempt,
          tried: attribution.tried,
          rejected: attribution.rejected.length,
          conversationId: context?.conversationId,
          ...(typeof context?.cost === 'number' ? { cost: context.cost } : {}),
          ...(typeof context?.tokens === 'number' ? { tokens: context.tokens } : {}),
          ...(runId ? { runId } : {}),
          ...(nodeId ? { nodeId } : {}),
          ...(scope?.requestId ? { requestId: scope.requestId } : {}),
        },
      })
      .catch((err) => this.logger.warn(`route audit failed: ${err?.message ?? err}`));
  }

  /**
   * A real call came back MODEL_NOT_FOUND: the vendor no longer serves
   * this model (retired, or never offered to this key). Its card is marked
   * failed so it leaves every model list and every plan, rather than being
   * offered again and failing the next run the same way. The card stays
   * (runs reference it); a passing check of that model brings it back.
   * Never rejects.
   */
  async markModelNotFound(organizationId: string, providerId: string, vendorModelId: string, error: string): Promise<void> {
    // A model on the customer's cloud is called through a transient
    // `endpoint:` provider; its card is kept current by the reconcile loop.
    if (!organizationId || !UUID_PATTERN.test(providerId ?? '') || !vendorModelId) return;
    try {
      const card = await this.models.findOne({ where: { organizationId, providerId, vendorModelId } });
      if (!card || card.validationStatus === 'failed') return;
      const wasUsable = card.status === 'active' && card.validationStatus === 'passed';
      const lastValidationError = error.slice(0, 1000);
      const status = card.status === 'active' ? 'error' : card.status;
      await this.models.update({ id: card.id }, { validationStatus: 'failed', lastValidatedAt: new Date(), lastValidationError, status });
      if (wasUsable && this.changes) {
        const provider = await this.providers.findOne({ where: { id: providerId, organizationId } });
        if (provider && providerAllowsModel(provider, vendorModelId)) {
          await this.changes.modelsChanged({ organizationId, providerId, appeared: [], gone: [{ card, reason: GONE_REASONS.modelNotFound }] });
        }
      }
      if (this.auditLog) {
        void this.auditLog
          .log({
            organizationId,
            action: AuditAction.MODEL_VALIDATED,
            resourceType: AuditResource.MODEL,
            resourceId: card.id,
            resourceName: card.name,
            details: { passed: false, error: lastValidationError, source: 'call', providerId },
          })
          .catch((err) => this.logger.warn(`model-not-found audit failed: ${err?.message ?? err}`));
      }
    } catch (err: any) {
      this.logger.warn(`marking ${vendorModelId} unavailable failed: ${err?.message ?? err}`);
    }
  }

  /**
   * A real call came back "no credits" (402, insufficient_quota, "credit
   * balance is too low"): the vendor took the key and refused to serve
   * anything on this account. The provider reads as unhealthy with that
   * error, and every model its check made usable goes back to waiting with
   * the reason "The provider's account has no credits.", the way a refused
   * key takes them out (docs/models.md, Readiness). The next passing key
   * check brings them back. With the provider's name, its error leads with
   * "Out of credits at <provider>." (what the Models page and the gate a
   * later run hits show). Never rejects.
   */
  async markProviderOutOfCredits(organizationId: string, providerId: string, error: string, providerName?: string): Promise<void> {
    if (!organizationId || !UUID_PATTERN.test(providerId ?? '')) return;
    try {
      const message = noCreditsError(error);
      const now = new Date();
      const providerError = providerName ? `${outOfCreditsAt(providerName)} ${message}` : message;
      await this.providers.update({ id: providerId, organizationId }, { isHealthy: false, lastHealthCheckAt: now, lastError: providerError, lastErrorAt: now });
      const cards = await this.models.find({ where: { organizationId, providerId } });
      const changed: Model[] = [];
      for (const card of cards) {
        const wasUsable = card.status === 'active';
        if (!withdrawCheckedCard(card, 'no_credits', message, now)) continue;
        await this.models.save(card);
        if (wasUsable) changed.push(card);
      }
      if (changed.length && this.changes) {
        const provider = await this.providers.findOne({ where: { id: providerId, organizationId } });
        const gone = changed.filter((card) => providerAllowsModel(provider, card.vendorModelId));
        if (gone.length) await this.changes.modelsChanged({ organizationId, providerId, appeared: [], gone: gone.map((card) => ({ card, reason: GONE_REASONS.noCredits })) });
      }
      if (changed.length && this.auditLog) {
        void this.auditLog
          .log({
            organizationId,
            action: AuditAction.MODEL_VALIDATED,
            resourceType: AuditResource.MODEL,
            resourceId: changed[0].id,
            resourceName: changed[0].name,
            details: { passed: false, count: changed.length, error: message, reason: 'no_credits', source: 'call', providerId },
          })
          .catch((err) => this.logger.warn(`no-credits audit failed: ${err?.message ?? err}`));
      }
    } catch (err: any) {
      this.logger.warn(`marking provider ${providerId} out of credits failed: ${err?.message ?? err}`);
    }
  }
}
