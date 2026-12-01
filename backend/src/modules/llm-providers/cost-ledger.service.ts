import { Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { Charge, CostByCurrency, addNonUsd, isBaseCurrency, normaliseCurrency } from '../../common/money';
import { getRequestContext } from '../../common/request-context';

/**
 * Where a call priced in a currency other than USD is recorded.
 *
 * Every cost column is US dollars (common/money.ts), and a call's USD part
 * reaches them the way it always did: through ChatResponse.cost, which the
 * run, the conversation and the provider each add up. (An agent's totals
 * are summed from its runs, agent-run-stats.ts, so they follow.) A EUR or
 * CHF price is never added there. It is added here, to the `nonUsdCost`
 * map next to each of those columns, keyed by currency.
 *
 * The run comes from the request context the run opened (runId,
 * workspaceRunId), so the twenty-odd places a run adds up step costs need
 * no change. Each write is one atomic jsonb increment in the database, and
 * the entity columns are marked update: false, so a later save of an older
 * in-memory row never overwrites it.
 *
 * The context also keeps a running map (`nonUsdCost`) for the scope, so a
 * workflow run can hold its per-run cap against it before the next save.
 */
@Injectable()
export class CostLedgerService {
  private readonly logger = new Logger(CostLedgerService.name);

  constructor(@Optional() private readonly dataSource?: DataSource) {}

  /** Record one call's charge. A USD charge, or none, is a no-op. Never throws. */
  async record(charge: Charge | null | undefined, target: { providerId?: string | null; conversationId?: string | null } = {}): Promise<void> {
    if (!charge || !Number.isFinite(charge.amount) || charge.amount <= 0 || isBaseCurrency(charge.currency)) return;
    const currency = normaliseCurrency(charge.currency);
    const ctx = getRequestContext();
    if (ctx) {
      // In place: a node's scope is a shallow copy of its run's, so the
      // run sees what its nodes spent through the same object.
      const map = ctx.nonUsdCost ?? (ctx.nonUsdCost = {});
      map[currency] = addNonUsd(map, { amount: charge.amount, currency })[currency];
    }
    if (!this.dataSource) return;

    const runIds = [...new Set([ctx?.runId, ctx?.workspaceRunId].filter((id): id is string => !!id))];
    const writes: Array<Promise<unknown>> = [];
    for (const runId of runIds) {
      writes.push(this.increment('agent_runs', runId, currency, charge.amount));
      writes.push(this.increment('agent_executions', runId, currency, charge.amount));
    }
    if (target.providerId) writes.push(this.increment('llm_providers', target.providerId, currency, charge.amount));
    if (target.conversationId) writes.push(this.increment('conversations', target.conversationId, currency, charge.amount));

    const results = await Promise.allSettled(writes);
    for (const r of results) {
      if (r.status === 'rejected') this.logger.warn(`could not record a ${currency} charge: ${r.reason?.message ?? r.reason}`);
    }
  }

  /** The charges recorded in the current scope so far, per currency. */
  scopeCosts(): CostByCurrency {
    return { ...(getRequestContext()?.nonUsdCost ?? {}) };
  }

  private increment(table: string, id: string, currency: string, amount: number): Promise<unknown> {
    return this.dataSource!.query(`UPDATE "${table}" SET "nonUsdCost" = ${INCREMENT} WHERE "id" = $3`, [currency, amount, id]);
  }
}

/** `nonUsdCost` with $2 added under the key $1, as one statement. */
const INCREMENT = `jsonb_set(COALESCE("nonUsdCost", '{}'::jsonb), ARRAY[$1::text],
  to_jsonb(ROUND((COALESCE(("nonUsdCost" ->> $1::text)::numeric, 0) + $2::numeric), 6)), true)`;
