import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** Which compatible API a pod's call came in on. */
export type HostedModelCallProtocol = 'anthropic_messages' | 'openai_chat' | 'openai_responses';

/**
 * One model call a coding CLI in a hosted pod made through almyty's model
 * pass-through (docs/hosted-runners.md, "Models from inside a pod"). It
 * is a spend source beside agent_runs and agent_executions, so the
 * organization's budgets see what pods spend. `agentId` and `runId` are
 * the agent and run holding the pod's workspace when the call came in
 * (null for a pod nobody's run is using); the run's cost includes the
 * call (agents/machine-spend.ts).
 */
@Entity('hosted_model_calls')
@Index(['organizationId', 'createdAt'])
export class HostedModelCall {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  organizationId: string;

  @Column({ type: 'uuid', nullable: true })
  agentId: string | null;

  /** The run (agent_runs) holding the workspace: its job's top-level run. */
  @Index('IDX_hosted_model_calls_runId')
  @Column({ type: 'uuid', nullable: true })
  runId: string | null;

  /** The CLI that made the call, from its User-Agent ("Claude Code"). */
  @Column({ type: 'varchar', length: 64, nullable: true })
  client: string | null;

  /** The workspace owner the pod token acts as. */
  @Column({ type: 'uuid', nullable: true })
  userId: string | null;

  @Index()
  @Column({ type: 'uuid' })
  hostedRunnerId: string;

  @Column({ type: 'uuid' })
  environmentId: string;

  @Column({ type: 'uuid' })
  workspaceId: string;

  @Column({ type: 'uuid', nullable: true })
  providerId: string | null;

  /** The catalog card that answered. */
  @Column({ type: 'uuid', nullable: true })
  modelId: string | null;

  @Column({ type: 'varchar', length: 255 })
  vendorModelId: string;

  @Column({ type: 'varchar', length: 32 })
  protocol: HostedModelCallProtocol;

  /** The upstream's HTTP status. */
  @Column({ type: 'int' })
  status: number;

  @Column({ type: 'boolean', default: false })
  stream: boolean;

  @Column({ type: 'int', default: 0 })
  inputTokens: number;

  @Column({ type: 'int', default: 0 })
  outputTokens: number;

  /** Of inputTokens, how many were read from the vendor's prompt cache. */
  @Column({ type: 'int', default: 0 })
  cacheReadTokens: number;

  /** Of inputTokens, how many were written to the vendor's prompt cache. */
  @Column({ type: 'int', default: 0 })
  cacheWriteTokens: number;

  /** Dollars, like agent_runs.totalCost. */
  @Column({ type: 'double precision', default: 0 })
  totalCost: number;

  /** Spend per currency, whole units ({ EUR: 0.02 }), USD included; totalCost is its USD entry (common/money.ts). */
  @Column({ type: 'jsonb', default: () => "'{}'" })
  costs: Record<string, number>;

  @Column({ type: 'int', default: 0 })
  durationMs: number;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
