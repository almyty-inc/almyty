import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { Agent } from './agent.entity';
import { Organization } from './organization.entity';

export enum AgentExecutionStatus {
  PENDING = 'pending',
  RUNNING = 'running',
  COMPLETED = 'completed',
  FAILED = 'failed',
  CANCELLED = 'cancelled',
  TIMEOUT = 'timeout',
  /**
   * A Code step's changes wait for a person in Approvals. Not terminal: once
   * they are decided the run carries on from that step (agents/workflow-approval.ts).
   */
  WAITING_APPROVAL = 'waiting_approval',
}

/**
 * Statuses a workflow execution never leaves.
 *
 * Shared, because three separate things now have to agree on the same
 * list: the cancellation service (which refuses to cancel a row that is
 * already one of these), the engine (whose terminal writes are guarded on
 * the row NOT already being one of these) and the execution reaper (which
 * only sweeps rows that are not).
 */
export const TERMINAL_EXECUTION_STATUSES: readonly AgentExecutionStatus[] = [
  AgentExecutionStatus.COMPLETED,
  AgentExecutionStatus.FAILED,
  AgentExecutionStatus.CANCELLED,
  AgentExecutionStatus.TIMEOUT,
];

@Entity('agent_executions')
@Index(['agentId', 'createdAt'])
@Index(['organizationId', 'createdAt'])
export class AgentExecution {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  agentId: string;

  @Column()
  organizationId: string;

  @Column({ nullable: true })
  userId: string;

  @Column({
    type: 'varchar',
    default: AgentExecutionStatus.PENDING,
  })
  status: AgentExecutionStatus;

  @Column({ type: 'json', nullable: true })
  input: Record<string, any>;

  @Column({ type: 'json', nullable: true })
  output: any;

  @Column({ type: 'json', nullable: true })
  nodeResults: Record<string, any>;

  @Column({ default: 0 })
  executionTime: number;

  @Column({ type: 'float', default: 0 })
  totalCost: number;

  /**
   * Spend in currencies other than USD, in whole units ({ EUR: 1.24 }),
   * which totalCost (USD only) never includes. Written only by
   * CostLedgerService as one atomic increment, so a save of this row never
   * writes it back (common/money.ts).
   */
  @Column({ type: 'jsonb', default: () => "'{}'", insert: false, update: false })
  nonUsdCost: Record<string, number>;

  @Column({ default: 0 })
  totalTokens: number;

  /**
   * The prompt/completion split of totalTokens, summed over the run's llm
   * nodes. Recorded because the OpenAI-compatible route has to answer with
   * prompt_tokens/completion_tokens and had nothing but zeros to give:
   * providers return the split and every layer above discarded it. Nodes
   * without a split (tool, transform) contribute to totalTokens only, so
   * these two sum to at most totalTokens rather than exactly to it.
   */
  @Column({ default: 0 })
  inputTokens: number;

  @Column({ default: 0 })
  outputTokens: number;

  @Column({ type: 'text', nullable: true })
  error: string;

  @Column({ type: 'json', nullable: true })
  metadata: Record<string, any>;

  /**
   * Where the run's result is POSTed when it ends (completed, failed,
   * cancelled, timed out), given by whoever started it through the API
   * (`callbackUrl` on POST /agents/:id/invoke; run-callback.service.ts).
   * Not selected by default: the URL may carry the receiver's own token
   * (n8n's resume URL does), so it is not read back with the run.
   */
  @Column({ type: 'text', nullable: true, select: false })
  callbackUrl?: string | null;

  /** When the result was handed to `callbackUrl`: claimed before the post, so it goes once. */
  @Column({ type: 'timestamptz', nullable: true })
  callbackSentAt?: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  @ManyToOne(() => Agent, agent => agent.executions, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'agentId' })
  agent: Agent;

  @ManyToOne(() => Organization, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'organizationId' })
  organization: Organization;

  // Helper methods
  getDurationInSeconds(): number {
    return Math.round(this.executionTime / 1000);
  }

  isSuccessful(): boolean {
    return this.status === AgentExecutionStatus.COMPLETED;
  }

  isFailed(): boolean {
    return this.status === AgentExecutionStatus.FAILED;
  }

  isRunning(): boolean {
    return this.status === AgentExecutionStatus.RUNNING;
  }
}
