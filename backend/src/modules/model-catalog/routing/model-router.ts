import type { Model, ModelCapabilities, ModelPrivacyTier } from '../../../entities/model.entity';
import { normaliseCurrency } from '../../../common/money';

/**
 * Router tier 1: choose which cards may answer a request, in order.
 *
 * Pure: takes the org's cards and a policy, returns an ordered list with
 * a rationale per entry. No learned routing, no embeddings, no calls out.
 * The caller (the chat runner) walks the list and moves on when a
 * candidate fails in a way that is not the request's fault.
 */

export type RouteObjective = 'cheapest' | 'fastest' | 'pinned';

export interface VerifyEscalationPolicy {
  /** Re-run with the next candidate in the plan, or keep the rejected answer and stop. */
  onVerifyFail: 'next-candidate' | 'stop';
  /** Upper bound on re-runs per request; absent means walk the rest of the plan. */
  maxEscalations?: number;
}

export interface RoutingPolicy {
  /** Most public tier the request may use. local < private_cloud < public. */
  privacyTier?: ModelPrivacyTier;
  /** Regions allowed; empty or absent means any. */
  regions?: string[];
  /** Capabilities the request needs; each true flag must be present on the card. */
  capabilities?: Partial<ModelCapabilities>;
  /** Smallest context window the request will accept; a card with an unknown one is skipped. */
  minContextLength?: number;
  /**
   * Hard ceiling on blended price per million tokens. Distinct from
   * `budgetHeadroomCents`, which is what is left to spend this period:
   * this one is a property of the job ("never answer this on a frontier
   * model"), so it holds however much budget remains.
   */
  maxBlendedPricePerMTok?: number;
  objective?: RouteObjective;
  /** Explicit order of card ids or vendor model ids; wins over the objective. */
  fallbackChain?: string[];
  /** For objective 'pinned': the card (or vendor model id) that must come first. */
  pinnedModel?: string;
  /** Cents the caller may still spend this period; cards priced above it per million are skipped. */
  budgetHeadroomCents?: number | null;
  /**
   * Provider ids or provider types to prefer, best first, applied BEFORE
   * cost ranking. Which account runs a model is a commercial decision and
   * is usually already made before we see the request, so cost ranks
   * inside a preference band rather than across bands. A provider not
   * named is not excluded, only ranked after those that are.
   */
  connectionPreference?: string[];
  /**
   * Tier 2: what to do when a verifier rejects an answer this plan produced.
   * Only honoured when MODEL_ROUTER_VERIFY_ESCALATION is on (see verify-escalation.ts).
   */
  escalation?: VerifyEscalationPolicy;
  /**
   * Candidates at the head of the plan already tried by an earlier attempt of
   * the same request (set by verify escalation); the plan starts after them.
   */
  skipCandidates?: number;
  /**
   * The organization's currency (settings.currency; the router fills it
   * in). "Cheapest" ranks models priced in it first, and the two price
   * limits above are in it: a model priced in another currency cannot be
   * held to them. Nothing is converted (common/money.ts).
   */
  currency?: string;
  /**
   * Only models priced in these currencies: the currencies the run's
   * spending limits are in (common/cost-caps.ts). A model with no known
   * price passes, as it does every spending limit.
   */
  allowedCurrencies?: string[];
}

export interface RouteCandidate {
  modelId: string;
  providerId: string | null;
  vendorModelId: string;
  modelVersionId: string | null;
  rationale: string;
}

const TIER_RANK: Record<ModelPrivacyTier, number> = { local: 0, private_cloud: 1, public: 2 };

function priceScore(card: Model): number | null {
  const p = card.effectivePricing();
  if (!p) return null;
  // Rough blended cost per million assuming replies are about a third of the prompt.
  return p.inPerMTok * 0.75 + p.outPerMTok * 0.25;
}

/** Where a card sorts on price: the home currency first, then other currencies by code, then unpriced. */
function priceRank(card: Model, home: string): { group: number; currency: string; price: number } {
  const price = priceScore(card);
  if (price == null) return { group: 2, currency: '', price: Number.POSITIVE_INFINITY };
  const currency = normaliseCurrency(card.effectivePricing()?.currency);
  return { group: currency === home ? 0 : 1, currency, price };
}

/** The blended price as the route's rationale says it, naming the card's own currency. */
function priceWords(card: Model, home: string): string {
  const price = priceScore(card);
  if (price == null) return 'unpriced';
  const currency = normaliseCurrency(card.effectivePricing()?.currency);
  return currency === home
    ? `${price.toFixed(2)} ${currency}/M blended`
    : `${price.toFixed(2)} ${currency}/M blended, ranked after ${home} prices, not compared with them`;
}

function matches(card: Model, key: string): boolean {
  return card.id === key || card.vendorModelId === key;
}

/** The hard filters: a card either qualifies for this request or it does not. */
export function eligible(card: Model, policy: RoutingPolicy): { ok: true } | { ok: false; reason: string } {
  // Every routed call is a conversation: a speech, transcription or image
  // model (the price feed's model kind) is never a candidate, however cheap.
  if (card.capabilities?.chat === false) return { ok: false, reason: 'not a chat model' };
  if (!card.isSelectable()) return { ok: false, reason: 'not usable yet' };
  if (policy.privacyTier && TIER_RANK[card.privacyTier] > TIER_RANK[policy.privacyTier]) {
    return { ok: false, reason: `privacy ${card.privacyTier} is not allowed here; this policy allows ${policy.privacyTier} or stricter` };
  }
  if (policy.regions && policy.regions.length > 0) {
    // An explicit allowlist is a data-residency statement: a card with no
    // known region cannot prove it is inside it, so it does not qualify.
    if (!card.region) return { ok: false, reason: 'region unknown, policy requires one of ' + policy.regions.join(', ') };
    if (!policy.regions.includes(card.region)) return { ok: false, reason: `region ${card.region} not allowed` };
  }
  for (const [cap, needed] of Object.entries(policy.capabilities ?? {})) {
    if (needed && !(card.capabilities as any)?.[cap]) return { ok: false, reason: `lacks ${cap}` };
  }
  if (policy.minContextLength != null) {
    // Same rule as regions: a requirement is a statement about the job, so
    // a card that cannot prove it meets the minimum does not qualify.
    // Silently accepting an unknown context window is how a 4k card ends
    // up filling a role that asked for 200k.
    if (card.contextLength == null) {
      return { ok: false, reason: `context length unknown, policy requires at least ${policy.minContextLength}` };
    }
    if (card.contextLength < policy.minContextLength) {
      return { ok: false, reason: `context ${card.contextLength} is below the required ${policy.minContextLength}` };
    }
  }
  // The card's currency, when it has a price; every price comparison below
  // is in the policy's currency only (common/money.ts).
  const pricedIn = priceScore(card) == null ? null : normaliseCurrency(card.effectivePricing()?.currency);
  const home = normaliseCurrency(policy.currency);
  if (policy.allowedCurrencies && pricedIn && !policy.allowedCurrencies.includes(pricedIn)) {
    return { ok: false, reason: `priced in ${pricedIn}, and this run has a spending limit in ${policy.allowedCurrencies.join(' and ') || 'no currency'} only` };
  }
  if (policy.maxBlendedPricePerMTok != null) {
    const score = priceScore(card);
    // Unpriced is not free. An explicit ceiling is a cost statement, and a
    // card with no price cannot prove it sits under one.
    if (score == null) {
      return { ok: false, reason: `price unknown, policy caps blended price at ${policy.maxBlendedPricePerMTok} ${home}/M` };
    }
    if (pricedIn !== home) {
      return { ok: false, reason: `priced in ${pricedIn}, and this policy caps the price in ${home}` };
    }
    if (score > policy.maxBlendedPricePerMTok) {
      return { ok: false, reason: `blended ${score.toFixed(2)} ${home}/M is more than the ${policy.maxBlendedPricePerMTok} ${home}/M this policy allows` };
    }
  }
  if (policy.budgetHeadroomCents != null) {
    const score = priceScore(card);
    // A million tokens at this price must fit in what is left, in the same
    // currency; unpriced cards are allowed (flagged elsewhere), a card
    // priced in another currency cannot be held to it.
    if (score != null && pricedIn !== home) return { ok: false, reason: `priced in ${pricedIn}, and the spend limit is in ${home}` };
    if (score != null && score * 100 > policy.budgetHeadroomCents) return { ok: false, reason: 'over the spend limit' };
  }
  return { ok: true };
}

/**
 * Order the pool by the caller's connection preference, before anything
 * else looks at it.
 *
 * Which account runs a model is a commercial decision: committed cloud
 * spend, a negotiated contract, a direct vendor relationship. It is
 * usually already made before we see the request, so it is not something
 * cost ranking gets to overturn. Cost then ranks inside each preference
 * band rather than across them. See docs/design/layers.md, L3.
 *
 * A card whose provider is not named keeps its place after those that
 * are, rather than being dropped: a preference says which account to
 * prefer, not which to forbid. Use the fallback chain for that.
 */
function byConnectionPreference(pool: Model[], preference: string[] | undefined): Model[] {
  if (!preference || preference.length === 0) return pool;
  const rank = new Map(preference.map((id, i) => [id, i] as const));
  const bandOf = (card: Model): number => {
    const byProvider = card.providerId != null ? rank.get(card.providerId) : undefined;
    if (byProvider !== undefined) return byProvider;
    const byType = card.providerType != null ? rank.get(card.providerType) : undefined;
    if (byType !== undefined) return byType;
    return preference.length;
  };
  // Stable within a band, so the objective's ordering survives inside it.
  return pool
    .map((card, i) => ({ card, band: bandOf(card), i }))
    .sort((a, b) => a.band - b.band || a.i - b.i)
    .map((e) => e.card);
}

export function selectCandidates(cards: Model[], policy: RoutingPolicy = {}): { candidates: RouteCandidate[]; rejected: Array<{ modelId: string; reason: string }> } {
  const rejected: Array<{ modelId: string; reason: string }> = [];
  const pool = cards.filter((c) => {
    const e = eligible(c, policy);
    if (e.ok === false) rejected.push({ modelId: c.id, reason: e.reason });
    return e.ok;

  });

  const toCandidate = (card: Model, rationale: string): RouteCandidate => ({
    modelId: card.id,
    providerId: card.providerId,
    vendorModelId: card.vendorModelId,
    modelVersionId: card.modelVersionId,
    rationale,
  });

  if (policy.fallbackChain && policy.fallbackChain.length > 0) {
    const ordered: RouteCandidate[] = [];
    policy.fallbackChain.forEach((key, i) => {
      const card = pool.find((c) => matches(c, key));
      if (card) ordered.push(toCandidate(card, `fallback chain position ${i + 1}`));
      else rejected.push({ modelId: key, reason: 'fallback entry not usable or unknown' });
    });
    return applySkip(ordered, rejected, policy);
  }

  const objective: RouteObjective = policy.objective ?? 'cheapest';
  let ranked: Model[];
  if (objective === 'fastest') {
    ranked = [...pool].sort((a, b) => (a.measuredLatencyMs?.p50 ?? Number.POSITIVE_INFINITY) - (b.measuredLatencyMs?.p50 ?? Number.POSITIVE_INFINITY));
  } else {
    // Prices are compared only within one currency; nothing converts them.
    // Cards priced in the organization's currency rank first by price, then
    // each other currency's cards by price, then the unpriced ones.
    const home = normaliseCurrency(policy.currency);
    ranked = [...pool].sort((a, b) => {
      const ka = priceRank(a, home);
      const kb = priceRank(b, home);
      return ka.group - kb.group || ka.currency.localeCompare(kb.currency) || ka.price - kb.price;
    });
  }
  // Preference outranks the objective: cost ranks inside a band, never
  // across one. A cheaper model on an account you did not ask for does
  // not beat a dearer model on the account you committed spend to.
  ranked = byConnectionPreference(ranked, policy.connectionPreference);
  if (objective === 'pinned' && policy.pinnedModel) {
    const pinned = ranked.find((c) => matches(c, policy.pinnedModel!));
    if (pinned) ranked = [pinned, ...ranked.filter((c) => c !== pinned)];
  }

  const candidates = ranked.map((card, i) => {
    const why =
      objective === 'pinned' && i === 0 && policy.pinnedModel && matches(card, policy.pinnedModel)
        ? 'pinned'
        : objective === 'fastest'
          ? `fastest (p50 ${card.measuredLatencyMs?.p50 ?? 'unknown'} ms), rank ${i + 1}`
          : `cheapest (${priceWords(card, normaliseCurrency(policy.currency))}), rank ${i + 1}`;
    return toCandidate(card, why);
  });
  return applySkip(candidates, rejected, policy);
}

/**
 * Tier 2 escalation re-issues a request with the candidates an earlier
 * attempt already answered from skipped. They stay visible in `rejected`
 * so the audit row explains why the plan did not start at the top.
 */
function applySkip(candidates: RouteCandidate[], rejected: Array<{ modelId: string; reason: string }>, policy: RoutingPolicy) {
  const skip = Math.max(0, Math.floor(policy.skipCandidates ?? 0));
  if (skip === 0) return { candidates, rejected };
  for (const c of candidates.slice(0, skip)) rejected.push({ modelId: c.modelId, reason: 'skipped after verify escalation' });
  return { candidates: candidates.slice(skip), rejected };
}
