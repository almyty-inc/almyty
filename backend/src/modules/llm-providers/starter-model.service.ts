import { Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectRedis } from '@nestjs-modules/ioredis';
import type * as Redis from 'ioredis';
import { Repository } from 'typeorm';

import { LlmProvider, LlmProviderStatus } from '../../entities/llm-provider.entity';
import { Organization } from '../../entities/organization.entity';
import { CompatRateLimiter } from '../agents/compat-rate-limit.helper';
import { LlmModelsHelper } from './llm-models.helper';
import { STARTER_PROVIDER_NAME, StarterModelError, starterModelConfig, type StarterModelConfig } from './starter-model.config';

export interface StarterAllowance {
  allowanceUsd: number;
  spentUsd: number;
  remainingUsd: number;
  exhausted: boolean;
}

/** How long a verified owner is remembered before it is read again. */
const VERIFIED_TTL_MS = 5 * 60_000;

/**
 * The starter connection (docs/models.md, "Starter model"): one provider
 * row per organization with no provider of its own, backed by almyty's key
 * from the server's configuration (starter-model.config.ts).
 *
 * - `ensureFor` makes the row for an organization that has no provider and
 *   whose owner has verified their email. The Models page, the model
 *   picker and the provider list call it; the catalog then checks it and
 *   lists its one model like any other connection.
 * - `assertUsable` runs before every call through it (the chat runner and
 *   the streaming path): the feature is on, the owner is verified, the
 *   allowance is not spent, and the organization is under its per-minute
 *   limit. Each refusal says what to do in plain words.
 * - `recordSpend` adds each call's price, in USD, to the organization's
 *   lifetime total (`organizations.starterSpentUsd`), atomically.
 */
@Injectable()
export class StarterModelService implements OnApplicationBootstrap {
  private readonly logger = new Logger(StarterModelService.name);
  /** Organizations known to have a provider (the starter, or their own); nothing more to make. */
  private readonly settled = new Set<string>();
  private readonly verified = new Map<string, number>();
  private readonly limiters = new Map<number, CompatRateLimiter>();

  constructor(
    @InjectRepository(LlmProvider) private readonly providers: Repository<LlmProvider>,
    @InjectRepository(Organization) private readonly organizations: Repository<Organization>,
    @Optional() private readonly modelsHelper?: LlmModelsHelper,
    @Optional() @InjectRedis() private readonly redis?: Redis.Redis,
  ) {}

  /** The configuration, or null when the feature is off. */
  config(): StarterModelConfig | null {
    return starterModelConfig();
  }

  /**
   * Keep the starter rows in step with the configuration: the provider and
   * model an operator set (the next sync lists the new model), or off when
   * the key was taken away.
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.reconcile();
    } catch (err: any) {
      this.logger.warn(`Starter connections not reconciled: ${err?.message ?? err}`);
    }
  }

  async reconcile(): Promise<void> {
    const cfg = this.config();
    if (!cfg) {
      await this.providers.update(
        { starter: true, status: LlmProviderStatus.ACTIVE },
        { status: LlmProviderStatus.INACTIVE, inactiveReason: 'switched_off', isHealthy: false },
      );
      return;
    }
    const rows = await this.providers.find({ where: { starter: true }, loadEagerRelations: false });
    for (const row of rows) {
      const sameVendor = row.type === cfg.provider;
      const sameModel = row.configuration?.model === cfg.model && row.allowedModels?.length === 1 && row.allowedModels[0] === cfg.model;
      if (sameVendor && sameModel && row.status === LlmProviderStatus.ACTIVE) continue;
      await this.providers.update({ id: row.id }, {
        type: cfg.provider,
        configuration: { ...cfg.configuration, model: cfg.model } as any,
        allowNewModels: false,
        allowedModels: [cfg.model],
        hiddenModels: null,
        status: LlmProviderStatus.ACTIVE,
        inactiveReason: null,
        modelsSyncedAt: null,
        ...(sameVendor ? {} : { isHealthy: true, lastHealthCheckAt: null as any, lastError: null as any }),
      });
    }
  }

  /**
   * Give the organization its starter connection when it has no provider at
   * all and its owner's email is verified. Idempotent and safe to race:
   * the partial unique index keeps it to one row. Never throws.
   */
  async ensureFor(organizationId: string | null | undefined): Promise<void> {
    const cfg = this.config();
    if (!cfg || !organizationId || this.settled.has(organizationId)) return;
    try {
      const existing = await this.providers.count({ where: { organizationId } });
      if (existing > 0) {
        this.settled.add(organizationId);
        return;
      }
      const ownerId = await this.verifiedOwner(organizationId);
      if (!ownerId) return;
      await this.providers
        .createQueryBuilder()
        .insert()
        .into(LlmProvider)
        .values({
          name: STARTER_PROVIDER_NAME,
          description: 'Paid by almyty, with a free allowance, so you can run agents before you connect your own provider.',
          type: cfg.provider,
          status: LlmProviderStatus.ACTIVE,
          organizationId,
          visibility: 'org',
          teamId: null,
          ownerUserId: ownerId,
          credentialId: null,
          usageCredentialId: null,
          configuration: { ...cfg.configuration, model: cfg.model } as any,
          capabilities: (this.modelsHelper?.getDefaultCapabilities(cfg.provider) ?? null) as any,
          allowNewModels: false,
          allowedModels: [cfg.model],
          hiddenModels: null,
          starter: true,
        })
        .orIgnore()
        .execute();
      this.settled.add(organizationId);
      this.logger.log(`Starter connection made for organization ${organizationId} (${cfg.provider} ${cfg.model})`);
    } catch (err: any) {
      this.logger.warn(`Starter connection for organization ${organizationId} not made: ${err?.message ?? err}`);
    }
  }

  /**
   * Refuse a call on the starter connection the organization may not make,
   * with words that say what to do. A provider that is not the starter
   * passes untouched.
   */
  async assertUsable(
    provider: Pick<LlmProvider, 'starter' | 'organizationId'> | null | undefined,
    /** countRate: false for a check ahead of the call that counts toward the per-minute limit. */
    opts: { countRate?: boolean } = {},
  ): Promise<void> {
    if (!provider?.starter) return;
    const cfg = this.config();
    if (!cfg) throw StarterModelError.off();
    if (!(await this.ownerIsVerified(provider.organizationId))) throw StarterModelError.unverified();
    const spent = await this.spentUsd(provider.organizationId);
    if (spent >= cfg.allowanceUsd) throw StarterModelError.allowanceUsed(cfg.allowanceUsd);
    if (cfg.ratePerMinute > 0 && opts.countRate !== false) {
      const info = await this.limiter(cfg.ratePerMinute).track(provider.organizationId);
      if (info.limited) throw StarterModelError.rateLimited(cfg.ratePerMinute);
    }
  }

  /**
   * Add a call's price (USD) to the organization's lifetime spend. True when
   * this call used up the allowance, so the caller takes the starter's
   * models out of the lists. Never throws.
   */
  async recordSpend(provider: Pick<LlmProvider, 'starter' | 'organizationId'> | null | undefined, usd: number | null | undefined): Promise<boolean> {
    if (!provider?.starter || !(typeof usd === 'number' && usd > 0)) return false;
    const cfg = this.config();
    try {
      const raw = await this.organizations.query(
        `UPDATE "organizations" SET "starterSpentUsd" = "starterSpentUsd" + $1 WHERE "id" = $2 RETURNING "starterSpentUsd"`,
        [usd, provider.organizationId],
      );
      // An UPDATE answers [rows, count] through TypeORM's postgres driver.
      const rows = Array.isArray(raw?.[0]) ? raw[0] : raw;
      const after = Number(rows?.[0]?.starterSpentUsd ?? 0);
      return !!cfg && after >= cfg.allowanceUsd && after - usd < cfg.allowanceUsd;
    } catch (err: any) {
      this.logger.warn(`Starter spend for organization ${provider.organizationId} not recorded: ${err?.message ?? err}`);
      return false;
    }
  }

  async allowanceFor(organizationId: string): Promise<StarterAllowance | null> {
    const cfg = this.config();
    if (!cfg) return null;
    const spentUsd = await this.spentUsd(organizationId);
    const remainingUsd = Math.max(0, cfg.allowanceUsd - spentUsd);
    return { allowanceUsd: cfg.allowanceUsd, spentUsd, remainingUsd, exhausted: spentUsd >= cfg.allowanceUsd };
  }

  /** Put the allowance on each starter connection of an API answer. */
  async attachAllowance(providers: Array<Partial<LlmProvider> & { starterAllowance?: StarterAllowance }>): Promise<void> {
    const starters = providers.filter((p) => p.starter && p.organizationId);
    if (starters.length === 0) return;
    for (const p of starters) {
      const allowance = await this.allowanceFor(p.organizationId!).catch(() => null);
      if (allowance) p.starterAllowance = allowance;
    }
  }

  private async spentUsd(organizationId: string): Promise<number> {
    // The column is not mapped on the Organization entity; this and recordSpend are its only readers and writer.
    const rows = await this.organizations.query(`SELECT "starterSpentUsd" FROM "organizations" WHERE "id" = $1`, [organizationId]);
    return Number(rows?.[0]?.starterSpentUsd ?? 0) || 0;
  }

  private async ownerIsVerified(organizationId: string): Promise<boolean> {
    const until = this.verified.get(organizationId);
    if (until && until > Date.now()) return true;
    const ok = !!(await this.verifiedOwner(organizationId));
    if (ok) this.verified.set(organizationId, Date.now() + VERIFIED_TTL_MS);
    return ok;
  }

  /** The organization's first owner whose email is verified, or null. */
  private async verifiedOwner(organizationId: string): Promise<string | null> {
    const rows = await this.providers.query(
      `SELECT u."id" FROM "user_organizations" m JOIN "users" u ON u."id" = m."userId"
        WHERE m."organizationId" = $1 AND m."role" = 'owner' AND m."isActive" = true
          AND (u."verifiedAt" IS NOT NULL OR u."isVerified" = true)
        ORDER BY m."joinedAt" ASC LIMIT 1`,
      [organizationId],
    );
    return rows?.[0]?.id ?? null;
  }

  private limiter(perMinute: number): CompatRateLimiter {
    let limiter = this.limiters.get(perMinute);
    if (!limiter) {
      limiter = new CompatRateLimiter('starter_rl', this.logger, this.redis, perMinute);
      this.limiters.set(perMinute, limiter);
    }
    return limiter;
  }
}
