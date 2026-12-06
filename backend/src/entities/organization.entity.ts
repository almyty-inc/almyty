import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  OneToMany,
  Index,
  BeforeInsert,
  BeforeUpdate,
} from 'typeorm';
import { UserOrganization } from './user-organization.entity';
import { Team } from './team.entity';
import { Api } from './api.entity';
import { Tool } from './tool.entity';
import { Gateway } from './gateway.entity';
import { LlmProvider } from './llm-provider.entity';
import { Conversation } from './conversation.entity';
import { UsageMetric } from './usage-metric.entity';
import type { RoutingPolicy } from '../modules/model-catalog/routing/model-router';
import { avoidReservedOrgSlug } from '../common/frontend/spa-routes';

export interface OrganizationSettings {
  maxApis?: number;
  maxTools?: number;
  maxGateways?: number;
  allowedApiTypes?: string[];
  defaultRateLimit?: {
    ttl: number;
    limit: number;
  };
  webhooks?: {
    enabled: boolean;
    endpoints: string[];
  };
  /** Routing policy an llm_call node that names neither a provider nor a policy falls back to. */
  /**
   * The organization's time zone (IANA name), as a run's models are told it
   * and as schedule message values are filled in. Unset, it is the owner's
   * profile time zone, then UTC (llm-providers/organization-time-zone.service.ts).
   */
  timezone?: string;
  /**
   * The currency the organization works in (ISO 4217, USD when unset).
   * A spending limit that names no currency is in it, and "cheapest"
   * routing ranks models priced in it first. Nothing is converted into it
   * (common/money.ts).
   */
  currency?: string;
  defaultRouting?: RoutingPolicy | null;
  /**
   * Hosts this organization may reach even though they resolve to a
   * private or loopback address. Per organization on purpose: the
   * install-wide env flags it stands next to open every private range to
   * every organization on the install, which is a far larger hole than
   * the one anybody is trying to make.
   */
  egressAllowlist?: string[];
  /**
   * Lower limits for run_code scripts than the install's (CODE_MODE_*;
   * code-mode/code-mode.settings.ts): maxCalls, maxInFlight,
   * defaultTimeoutMs, maxTimeoutMs, memoryMb, logCapChars, resultCapChars,
   * maxCodeChars. A number above the install's is ignored.
   */
  codeMode?: Partial<Record<string, number>>;
  /**
   * Tighter Always on limits than the plan's (agents/always-on/always-on-capacity.ts):
   * timerFloorMinutes (longer only), maxWakesPerHour and includedAgents (fewer
   * only; it counts hosted-home agents alone). And a data-only fallback for
   * when a daily summary goes out, behind the agent's own setting and the
   * owner's time zone (agents/always-on/always-on-digest.ts): digestTime
   * ("HH:MM") and digestTimezone.
   */
  alwaysOn?: {
    timerFloorMinutes?: number;
    maxWakesPerHour?: number;
    includedAgents?: number;
    digestTime?: string;
    digestTimezone?: string;
  };
  /**
   * Tighter hosted runner limits than the plan's (ee billing,
   * hosted-capacity.ts): maxConcurrentRunners, maxWorkspaces,
   * monthlyCeilingHours and monthlyCeilingUsd, each only lower. Owners and
   * admins set the first two and the dollar limit on the Hosted tab
   * (PUT /environments/capacity/limits, hosted-limits.service.ts).
   */
  hostedCapacity?: {
    maxConcurrentRunners?: number;
    maxWorkspaces?: number;
    monthlyCeilingHours?: number;
    monthlyCeilingUsd?: number;
  };
}

@Entity('organizations')
@Index(['name'], { unique: true })
@Index(['slug'], { unique: true })
export class Organization {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ unique: true })
  name: string;

  @Column({ unique: true })
  slug: string;

  @Column({ nullable: true })
  description: string;

  @Column({ nullable: true })
  website: string;

  @Column({ nullable: true })
  logo: string;

  @Column({ default: true })
  isActive: boolean;

  @Column({ type: 'jsonb', nullable: true })
  settings: OrganizationSettings;

  @Column({ type: 'json', nullable: true })
  agentDefaults: {
    personality?: string;
    rules?: string;
    /** In the organization's currency (settings.currency), whole units. */
    maxCostPerRun?: number;
    /** Run cost limits in other currencies, whole units of each ({ EUR: 0.8 }). */
    maxCostPerRunByCurrency?: Record<string, number>;
    maxStepsPerRun?: number;
  };

  @Column({ type: 'json', nullable: true })
  billingInfo: Record<string, any>;

  @Column({ default: 'free' })
  plan: string; // free, pro, enterprise

  @Column({ nullable: true })
  planExpiresAt: Date;

  // organizations."starterSpentUsd" (migration StarterModel1791002500000) is
  // deliberately not mapped here: StarterModelService grows and reads it
  // with its own SQL, so no save writes it back and no other read or insert
  // of an organization touches it.

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  @OneToMany(() => UserOrganization, userOrg => userOrg.organization)
  members: UserOrganization[];

  @OneToMany(() => Team, team => team.organization)
  teams: Team[];

  @OneToMany(() => Api, api => api.organization)
  apis: Api[];

  @OneToMany(() => Tool, tool => tool.organization)
  tools: Tool[];

  @OneToMany(() => Gateway, gateway => gateway.organization)
  gateways: Gateway[];

  @OneToMany(() => LlmProvider, provider => provider.organization)
  llmProviders: LlmProvider[];

  @OneToMany(() => Conversation, conversation => conversation.organization)
  conversations: Conversation[];

  @OneToMany(() => UsageMetric, metric => metric.organization)
  usageMetrics: UsageMetric[];

  @BeforeInsert()
  @BeforeUpdate()
  generateSlug() {
    if (!this.slug && this.name) {
      const baseSlug = this.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

      // Use simple slug - uniqueness is enforced by database unique constraint
      // If there's a collision, the database will throw an error. A name
      // that lands on a path the single image's frontend answers (`assets`,
      // `settings`, ...) gets `-org` appended, see spa-routes.ts.
      this.slug = avoidReservedOrgSlug(baseSlug);
    }
  }

  // Methods
  getOwners(): UserOrganization[] {
    return this.members?.filter(m => m.role === 'owner') || [];
  }

  getAdmins(): UserOrganization[] {
    return this.members?.filter(m => ['owner', 'admin'].includes(m.role)) || [];
  }

  // No canAddMoreApis() / canAddMoreGateways() / canAddMoreTools(): each
  // read a relation no production path loads, so they always answered
  // "yes". The limits are enforced by COUNT under a per-organization lock
  // in modules/apis/api-quota.ts, modules/gateways/gateway-quota.ts and
  // modules/tools/tool-quota.ts.
}