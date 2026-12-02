import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { AgentRun } from '../../entities/agent-run.entity';
import { AgentExecution } from '../../entities/agent-execution.entity';
import { HostedModelCall } from '../../entities/hosted-model-call.entity';
import { SpendGranularity, normalizeGranularity } from './spend-period.util';
import { notOthersPrivateAgent } from '../monitoring/private-rows';
import { BASE_CURRENCY, normaliseCurrency } from '../../common/money';
import { currencyKeysSql, sumCostSql } from '../../common/cost-sql';

/** Cents per currency other than USD ({ EUR: 124.5 }). Never added to a USD figure. */
export type OtherCurrencyCents = Record<string, number>;

export interface SpendScope {
  organizationId: string;
  /** Narrow to one agent. Undefined/null = all agents in the org. */
  agentId?: string | null;
  /** Inclusive lower bound (period start). */
  from: Date;
  /** Exclusive upper bound. Defaults to "now" (open-ended). */
  to?: Date;
}

export interface SpendBucket {
  periodStart: string;
  /** USD cents. */
  spentCents: number;
  runCount: number;
  /** Spend in other currencies, per currency, in cents of each. */
  otherCurrencyCents: OtherCurrencyCents;
}

export interface SpendByAgent {
  agentId: string;
  spentCents: number;
  runCount: number;
  otherCurrencyCents: OtherCurrencyCents;
}

export interface SpendByTeam {
  /** Null for org-scoped agents that belong to no team. */
  teamId: string | null;
  spentCents: number;
  runCount: number;
  otherCurrencyCents: OtherCurrencyCents;
}

export interface SpendSummary {
  /** USD cents. */
  totalCents: number;
  /** Spend in other currencies over the same period, per currency. */
  otherCurrencyCents: OtherCurrencyCents;
  timeseries: SpendBucket[];
  byAgent: SpendByAgent[];
}

export interface SpendForecast {
  /** Projected spend for the next `periodsAhead` buckets, in cents. */
  projectedCents: number;
  /** Per-bucket slope (cents/period) from the least-squares fit. */
  perPeriodCents: number;
  periodsAhead: number;
  basis: 'linear' | 'insufficient-data';
}

/** A currency code safe to name in SQL: three capital letters, nothing else. */
const CURRENCY_CODE = /^[A-Z]{3}$/;

/**
 * Read-side spend aggregation (T2.1), in cents of each currency.
 *
 * Every spend table has a `costs` map per currency (common/money.ts), USD
 * one entry like any other. Every sum here is of one currency, built by
 * common/cost-sql.ts: nothing adds two currencies together. The USD
 * figures (`spentCents`, `totalCents`) are the USD entry; every other
 * currency is beside them in `otherCurrencyCents`.
 *
 * An agent spends money in one of two shapes and this service has to
 * cover both. An autonomous agent runs on the step processor and writes
 * `agent_runs`; a workflow agent runs on the pipeline engine and writes
 * `agent_executions` and never an AgentRun. Reading only `agent_runs`
 * meant every workflow agent showed nothing on the Cost tab, reported a
 * period-to-date of 0, could never trip `enforceForRun`, and never sent
 * a spend-alert email.
 *
 * Covered on the READ side, by unioning the two tables here, rather than
 * by having the pipeline engine write an AgentRun shell. A shell would
 * have to carry steps, limits, a conversation and a status enum the
 * workflow path has no meaning for; it would show up in every run list
 * and in `a2a-task.handler`'s queries, and the run reaper would sweep
 * it. This service already documents itself as the single read-side
 * aggregation point, so one place changes and every surface above it —
 * Cost tab, forecast, budget enforcement, alerts — is covered at once.
 */
@Injectable()
export class SpendService {
  constructor(
    @InjectRepository(AgentRun)
    private readonly runRepo: Repository<AgentRun>,
    @InjectRepository(AgentExecution)
    private readonly executionRepo: Repository<AgentExecution>,
    // Hosted pods' model calls through the pass-through: spend no agent
    // made, counted in the organization's totals and budgets. Optional so
    // the positional spec harnesses keep working.
    @Optional()
    @InjectRepository(HostedModelCall)
    private readonly hostedCallRepo?: Repository<HostedModelCall>,
  ) {}

  /**
   * Dollars as cents, fractions kept (to a millionth of a dollar): a model
   * call costs a fraction of a cent, and a one-cent budget is measured
   * against those fractions rather than against zero.
   */
  private toCents(dollars: string | number | null | undefined): number {
    return Math.round(parseFloat(String(dollars ?? '0')) * 1_000_000) / 10_000;
  }

  /**
   * The spend tables share the four columns this service needs
   * (organizationId, agentId, totalCost, createdAt), so each aggregation
   * runs the same query per table under a shared alias and merges. Missing
   * repo = the autonomous half only, which keeps a caller that predates
   * the workflow half working rather than throwing. `perAgent` is false
   * for a table whose rows name no agent (a pod's model calls), which the
   * per-agent breakdown leaves out.
   */
  private spendSources(): Array<{ repo: Repository<any>; alias: string; perAgent: boolean }> {
    const sources: Array<{ repo: Repository<any>; alias: string; perAgent: boolean }> = [
      { repo: this.runRepo, alias: 'run', perAgent: true },
    ];
    if (this.executionRepo) sources.push({ repo: this.executionRepo, alias: 'run', perAgent: true });
    if (this.hostedCallRepo) sources.push({ repo: this.hostedCallRepo, alias: 'run', perAgent: false });
    return sources;
  }

  /** The SUM of one currency's spend over the rows (common/cost-sql.ts): never two currencies in one number. */
  private sumOf(alias: string, currency: string): string {
    return sumCostSql(alias, currency);
  }

  /**
   * The currencies other than USD anything in the organization spent in
   * over the period. Read first, so each aggregation can sum each one in
   * its own column rather than unnesting the maps row by row.
   */
  async currenciesSpent(organizationId: string, from: Date, to?: Date): Promise<string[]> {
    const found = new Set<string>();
    for (const { repo, alias } of this.spendSources()) {
      const qb = repo
        .createQueryBuilder(alias)
        .select(`DISTINCT ${currencyKeysSql(alias)}`, 'currency')
        .where(`${alias}.organizationId = :orgId`, { orgId: organizationId })
        .andWhere(`${alias}.createdAt >= :from`, { from });
      if (to) qb.andWhere(`${alias}.createdAt < :to`, { to });
      const rows = await qb.getRawMany<{ currency: string }>();
      for (const r of rows ?? []) {
        const code = normaliseCurrency(r?.currency);
        if (code !== BASE_CURRENCY && CURRENCY_CODE.test(code)) found.add(code);
      }
    }
    return [...found].sort();
  }

  /** One column per other currency, named cur_<CODE>. */
  private withCurrencyColumns<T extends { addSelect: (sel: string, alias: string) => T }>(qb: T, alias: string, currencies: string[]): T {
    for (const c of currencies) qb.addSelect(this.sumOf(alias, c), `cur_${c}`);
    return qb;
  }

  /** The cur_<CODE> columns of a raw row as cents per currency, zeros left out. */
  private otherOf(row: Record<string, any>, currencies: string[]): OtherCurrencyCents {
    const out: OtherCurrencyCents = {};
    for (const c of currencies) {
      const cents = this.toCents(row?.[`cur_${c}`]);
      if (cents) out[c] = cents;
    }
    return out;
  }

  private addOther(into: OtherCurrencyCents, more: OtherCurrencyCents): void {
    for (const [c, cents] of Object.entries(more)) {
      into[c] = Math.round(((into[c] ?? 0) + cents) * 10_000) / 10_000;
    }
  }

  /**
   * Period-to-date spend for a scope, in cents of `currency` (USD unless
   * said). Used by the enforcement hook to compare against a budget's
   * `limitCents`, in the budget's own currency.
   *
   * Sums BOTH execution shapes. Reading only `agent_runs` meant a
   * workflow agent's budget could never trip, however much it spent.
   */
  async periodToDateCents(scope: SpendScope, currency: string = BASE_CURRENCY): Promise<number> {
    const code = normaliseCurrency(currency);
    const totals = await Promise.all(
      this.spendSources().map(async ({ repo, alias }) => {
        const qb = repo
          .createQueryBuilder(alias)
          .select(this.sumOf(alias, code), 'total')
          .where(`${alias}.organizationId = :orgId`, { orgId: scope.organizationId })
          .andWhere(`${alias}.createdAt >= :from`, { from: scope.from });
        if (scope.to) qb.andWhere(`${alias}.createdAt < :to`, { to: scope.to });
        if (scope.agentId) qb.andWhere(`${alias}.agentId = :agentId`, { agentId: scope.agentId });

        const row = await qb.getRawOne<{ total: string }>();
        return this.toCents(row?.total);
      }),
    );
    return Math.round(totals.reduce((a, b) => a + b, 0) * 10_000) / 10_000;
  }

  /**
   * Spend over time + breakdown by agent for the Cost tab (T2.2).
   *
   * `viewerId` is the calling user. The per-agent breakdown leaves out
   * another member's private agents, and every agent in `hiddenAgentIds`
   * (team agents outside the viewer's teams): a row names the agent and
   * its spend. A null viewer gets no private agent's row. The total and the
   * timeseries stay org-wide sums -- they are the org's spend, which the
   * org-wide budgets are measured against, and name no agent.
   */
  async getSummary(
    organizationId: string,
    opts: {
      from: Date;
      to?: Date;
      granularity?: SpendGranularity | string;
      viewerId: string | null;
      /** Agents the viewer may not see; their rows are left out of the breakdown. */
      hiddenAgentIds?: string[];
    },
  ): Promise<SpendSummary> {
    const bucket = normalizeGranularity(opts.granularity as string | undefined);
    const currencies = await this.currenciesSpent(organizationId, opts.from, opts.to);

    const [totalCents, otherCurrencyCents, timeseries, byAgent] = await Promise.all([
      this.periodToDateCents({ organizationId, from: opts.from, to: opts.to }),
      this.otherCurrencyTotals({ organizationId, from: opts.from, to: opts.to }, currencies),
      this.timeseries(organizationId, opts.from, opts.to, bucket, currencies),
      this.byAgent(organizationId, opts.from, opts.to, opts.viewerId ?? null, opts.hiddenAgentIds ?? [], currencies),
    ]);

    return { totalCents, otherCurrencyCents, timeseries, byAgent };
  }

  /** Period spend in each other currency, cents of each. */
  async otherCurrencyTotals(scope: SpendScope, currencies?: string[]): Promise<OtherCurrencyCents> {
    const codes = currencies ?? (await this.currenciesSpent(scope.organizationId, scope.from, scope.to));
    const out: OtherCurrencyCents = {};
    for (const code of codes) {
      const cents = await this.periodToDateCents(scope, code);
      if (cents) out[code] = cents;
    }
    return out;
  }

  private async timeseries(
    organizationId: string,
    from: Date,
    to: Date | undefined,
    bucket: SpendGranularity,
    currencies: string[] = [],
  ): Promise<SpendBucket[]> {
    const perSource = await Promise.all(
      this.spendSources().map(async ({ repo, alias }) => {
        const qb = repo
          .createQueryBuilder(alias)
          .select(`date_trunc(:bucket, ${alias}.createdAt)`, 'periodStart')
          .addSelect(`${this.sumOf(alias, BASE_CURRENCY)}`, 'total')
          .addSelect('COUNT(*)', 'count');
        this.withCurrencyColumns(qb, alias, currencies)
          .where(`${alias}.organizationId = :orgId`, { orgId: organizationId })
          .andWhere(`${alias}.createdAt >= :from`, { from })
          .setParameter('bucket', bucket)
          .groupBy(`date_trunc(:bucket, ${alias}.createdAt)`)
          .orderBy(`date_trunc(:bucket, ${alias}.createdAt)`, 'ASC');
        if (to) qb.andWhere(`${alias}.createdAt < :to`, { to });

        return qb.getRawMany<{ periodStart: Date; total: string; count: string }>();
      }),
    );

    // Merge the two shapes' buckets: a period with both an autonomous run
    // and a workflow execution is one bucket, not two.
    const merged = new Map<string, { spentCents: number; runCount: number; otherCurrencyCents: OtherCurrencyCents }>();
    for (const rows of perSource) {
      for (const r of rows) {
        const key = new Date(r.periodStart).toISOString();
        const acc = merged.get(key) ?? { spentCents: 0, runCount: 0, otherCurrencyCents: {} };
        acc.spentCents += this.toCents(r.total);
        acc.runCount += parseInt(r.count, 10);
        this.addOther(acc.otherCurrencyCents, this.otherOf(r, currencies));
        merged.set(key, acc);
      }
    }

    return [...merged.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([periodStart, v]) => ({ periodStart, ...v }));
  }

  private async byAgent(
    organizationId: string,
    from: Date,
    to: Date | undefined,
    viewerId: string | null,
    hiddenAgentIds: string[],
    currencies: string[] = [],
  ): Promise<SpendByAgent[]> {
    // The top 50 spenders in each currency, each table read with LIMIT 50
    // ordered by that currency's own sum: an agent that spent only in EUR
    // is ranked among the EUR spenders, never by adding its EUR to anyone's
    // dollars, and no table is read whole.
    const ranked = [BASE_CURRENCY, ...currencies.filter((c) => c !== BASE_CURRENCY)];
    const sources = this.spendSources().filter((s) => s.perAgent);
    const perSource = await Promise.all(
      sources.flatMap(({ repo, alias }, sourceIndex) =>
        ranked.map(async (rankBy) => {
          const qb = repo
            .createQueryBuilder(alias)
            .select(`${alias}.agentId`, 'agentId')
            .addSelect(`${this.sumOf(alias, BASE_CURRENCY)}`, 'total')
            .addSelect('COUNT(*)', 'count');
          this.withCurrencyColumns(qb, alias, currencies)
            .where(`${alias}.organizationId = :orgId`, { orgId: organizationId })
            .andWhere(`${alias}.createdAt >= :from`, { from })
            .andWhere(notOthersPrivateAgent(`${alias}."agentId"`), { privateViewerId: viewerId })
            .groupBy(`${alias}.agentId`)
            .having(`${this.sumOf(alias, rankBy)} > 0`)
            .orderBy(this.sumOf(alias, rankBy), 'DESC')
            .limit(50);
          if (to) qb.andWhere(`${alias}.createdAt < :to`, { to });
          // Team agents outside the viewer's teams, resolved by the caller
          // (BudgetsService.hiddenAgentIds). A null agentId names no agent.
          if (hiddenAgentIds.length > 0) {
            qb.andWhere(`(${alias}."agentId" IS NULL OR ${alias}."agentId" NOT IN (:...hiddenAgentIds))`, { hiddenAgentIds });
          }
          const rows = await qb.getRawMany<{ agentId: string; total: string; count: string }>();
          return { sourceIndex, rows: rows ?? [] };
        }),
      ),
    );

    // An agent can be run in both modes over its life, so the two halves
    // are summed per agent. The same agent can come back once per currency
    // from one table; it is counted once per table.
    const merged = new Map<string, { spentCents: number; runCount: number; otherCurrencyCents: OtherCurrencyCents }>();
    const seen = new Set<string>();
    for (const { sourceIndex, rows } of perSource) {
      for (const r of rows) {
        const key = `${sourceIndex}:${r.agentId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const acc = merged.get(r.agentId) ?? { spentCents: 0, runCount: 0, otherCurrencyCents: {} };
        acc.spentCents += this.toCents(r.total);
        acc.runCount += parseInt(r.count, 10);
        this.addOther(acc.otherCurrencyCents, this.otherOf(r, currencies));
        merged.set(r.agentId, acc);
      }
    }

    return [...merged.entries()]
      .map(([agentId, v]) => ({ agentId, ...v }))
      .filter((a) => a.spentCents > 0 || Object.keys(a.otherCurrencyCents).length > 0)
      .sort((a, b) => b.spentCents - a.spentCents || Object.keys(b.otherCurrencyCents).length - Object.keys(a.otherCurrencyCents).length);
  }

  /**
   * Cost attributed per team (T5.4 chargeback). Runs carry no team of
   * their own, so we join through the owning agent's `teamId`. Org-scoped
   * agents (no team) roll up under a `null` bucket.
   */
  async byTeam(
    organizationId: string,
    from: Date,
    to?: Date,
  ): Promise<SpendByTeam[]> {
    const currencies = await this.currenciesSpent(organizationId, from, to);
    const perSource = await Promise.all(
      this.spendSources().map(async ({ repo, alias }) => {
        const qb = repo
          .createQueryBuilder(alias)
          .leftJoin('agents', 'agent', `agent.id = ${alias}.agentId`)
          .select('agent.teamId', 'teamId')
          .addSelect(`${this.sumOf(alias, BASE_CURRENCY)}`, 'total')
          .addSelect('COUNT(*)', 'count');
        this.withCurrencyColumns(qb, alias, currencies)
          .where(`${alias}.organizationId = :orgId`, { orgId: organizationId })
          .andWhere(`${alias}.createdAt >= :from`, { from })
          .groupBy('agent.teamId')
          .orderBy(`${this.sumOf(alias, BASE_CURRENCY)}`, 'DESC');
        if (to) qb.andWhere(`${alias}.createdAt < :to`, { to });

        return qb.getRawMany<{ teamId: string | null; total: string; count: string }>();
      }),
    );

    const merged = new Map<string | null, { spentCents: number; runCount: number; otherCurrencyCents: OtherCurrencyCents }>();
    for (const rows of perSource) {
      for (const r of rows) {
        const key = r.teamId ?? null;
        const acc = merged.get(key) ?? { spentCents: 0, runCount: 0, otherCurrencyCents: {} };
        acc.spentCents += this.toCents(r.total);
        acc.runCount += parseInt(r.count, 10);
        this.addOther(acc.otherCurrencyCents, this.otherOf(r, currencies));
        merged.set(key, acc);
      }
    }

    return [...merged.entries()]
      .map(([teamId, v]) => ({ teamId, ...v }))
      .sort((a, b) => b.spentCents - a.spentCents);
  }
  /**
   * Simple least-squares linear forecast (T5.4). Fits a line to the spend
   * timeseries and projects the total spend over the next `periodsAhead`
   * buckets, clamping any negative projection to zero. With fewer than two
   * points there is nothing to fit — we carry the last observed value.
   */
  forecast(timeseries: Array<Pick<SpendBucket, 'spentCents'>>, periodsAhead = 1): SpendForecast {
    const ys = timeseries.map((b) => b.spentCents);
    const n = ys.length;
    const ahead = Math.max(1, periodsAhead);

    if (n < 2) {
      const last = n === 1 ? Math.max(0, ys[0]) : 0;
      return {
        projectedCents: last * ahead,
        perPeriodCents: 0,
        periodsAhead: ahead,
        basis: 'insufficient-data',
      };
    }

    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (let i = 0; i < n; i++) {
      sx += i;
      sy += ys[i];
      sxx += i * i;
      sxy += i * ys[i];
    }
    const denom = n * sxx - sx * sx;
    const slope = denom === 0 ? 0 : (n * sxy - sx * sy) / denom;
    const intercept = (sy - slope * sx) / n;

    let projected = 0;
    for (let k = 0; k < ahead; k++) {
      const x = n + k;
      projected += Math.max(0, slope * x + intercept);
    }

    return {
      projectedCents: Math.round(projected),
      perPeriodCents: Math.round(slope),
      periodsAhead: ahead,
      basis: 'linear',
    };
  }
}