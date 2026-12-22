import {
  Entity, Column, PrimaryGeneratedColumn, CreateDateColumn, UpdateDateColumn,
  ManyToOne, JoinColumn, Index,
} from 'typeorm';
import { Agent } from './agent.entity';
import { Organization } from './organization.entity';
import { Conversation } from './conversation.entity';
import type { ExecutionPrincipal } from '../common/authorization/execution-access.service';

export enum AgentRunStatus {
  PENDING = 'pending',
  RUNNING = 'running',
  WAITING_INPUT = 'waiting_input',
  SLEEPING = 'sleeping',
  COMPLETED = 'completed',
  FAILED = 'failed',
  CANCELLED = 'cancelled',
  TIMEOUT = 'timeout',
  /** Run paused on a HITL approval gate. Resumes on approve, terminates on reject. */
  WAITING_APPROVAL = 'waiting_approval',
  /**
   * Run paused on a client tool call (an editor tool the caller runs, see
   * agents/client-tools.ts). Resumes when the caller posts the outcome, or
   * when the call times out.
   */
  WAITING_CLIENT_TOOL = 'waiting_client_tool',
}

export enum AgentMode {
  WORKFLOW = 'workflow',
  AUTONOMOUS = 'autonomous',
}

/** Which hosted machine ran a step's tool call, and how long it took to start when it had to. */
export interface StepMachine {
  environmentId: string;
  /** The environment's name, when the tool is one of its own (`env.<name>.*`). */
  environment: string | null;
  hostedRunnerId: string;
  workspaceId: string;
  /** From the first "the machine is starting" answer to the call that ran; absent when it was up. */
  coldStartMs?: number;
}
@Entity('agent_runs')
@Index(['agentId', 'createdAt'])
@Index(['organizationId', 'createdAt'])
@Index(['status'])
@Index('IDX_agent_runs_conversationId', ['conversationId'])
@Index('IDX_agent_runs_channelId_updatedAt', ['channelId', 'updatedAt'], { where: '"channelId" IS NOT NULL' })
@Index('IDX_agent_runs_nextWakeAt', ['nextWakeAt'], { where: '"nextWakeAt" IS NOT NULL' })
export class AgentRun {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  agentId: string;

  @Column()
  organizationId: string;

  /**
   * The dashboard user who started this run, when one did.
   *
   * Null for a run a visitor started on a published surface. An end
   * user is not a user: they have no account here, and writing their id
   * into this column puts a value in it that no `users` row matches.
   */
  @Column({ nullable: true })
  userId: string;

  /**
   * The visitor who started this run, when it came from a published
   * surface rather than the dashboard.
   */
  @Column({ type: 'uuid', nullable: true })
  endUserId: string | null;

  /**
   * The channel (web chat, widget, messaging platform, A2A) this run
   * answered on, when it came from one. What the channel spend caps sum:
   * see gateways/channel-policy.service.ts. Not a foreign key, like
   * endUserId: a run outlives the channel it was served on.
   */
  @Column({ type: 'uuid', nullable: true })
  channelId: string | null;

  /**
   * Whose scope this run executes in: the user who started it (session,
   * API key, the agent owner at a schedule tick) or the gateway it came
   * through. Every nested step -- child runs, tool calls -- is authorized
   * against this, never against the child resource (see
   * common/authorization/execution-access.service.ts). Child runs copy
   * their parent's.
   */
  @Column({ type: 'jsonb', nullable: true })
  principal: ExecutionPrincipal | null;

  @Column({ nullable: true })
  conversationId: string;

  @Column({ type: 'varchar', default: AgentMode.WORKFLOW })
  mode: AgentMode;

  @Column({ type: 'varchar', default: AgentRunStatus.PENDING })
  status: AgentRunStatus;

  @Column({ type: 'json', default: {} })
  workingMemory: Record<string, any>;

  @Column({ type: 'json', default: [] })
  steps: Array<{
    type: string;
    /**
     * The role that made this step, on an autonomous run: which slot of
     * the agent's models (main, drafter, checker, ...) acted, so a run
     * shows which model did what and what each cost.
     */
    role?: { key: string; name: string; purpose: string; kind: 'model' | 'agent' };
    input?: any;
    output?: any;
    /** USD; `costs` is the step's spend per currency (common/money.ts). */
    cost?: number;
    costs?: Record<string, number>;
    tokens?: { input: number; output: number };
    duration?: number;
    timestamp: string;
    error?: string;
    /** The hosted machine a tool call ran on (agents/step-machine.ts). */
    machine?: StepMachine;
  }>;

  @Column({ default: 0 })
  currentStep: number;

  @Column({ default: 50 })
  maxSteps: number;

  @Column({ type: 'json', nullable: true })
  input: Record<string, any>;

  @Column({ type: 'json', nullable: true })
  output: any;

  @Column({ type: 'text', nullable: true })
  error: string;

  @Column({ type: 'float', default: 0 })
  totalCost: number;

  /**
   * Spend per currency, whole units of each ({ USD: 0.4, EUR: 1.24 }),
   * USD included (common/money.ts). totalCost above is its USD entry, kept
   * for older reads. Added to on the same path as totalCost and saved in
   * the same fenced write, so it is counted exactly once.
   */
  @Column({ type: 'jsonb', default: () => "'{}'" })
  costs: Record<string, number>;

  @Column({ default: 0 })
  totalTokens: number;

  @Column({ default: 0 })
  executionTime: number;

  /**
   * Depth of this run inside the run-scoped budget ledger. A run started
   * directly is 0; a sub-agent or collaboration member is its parent's
   * depth plus one. Bounded by the resolved maxRecursionDepth so nested
   * work stays inside one budget rather than multiplying alongside it.
   */
  @Column({ default: 0 })
  recursionDepth: number;

  /** Tool calls made so far, checked against the resolved maxToolCalls. */
  @Column({ default: 0 })
  toolCallCount: number;

  /**
   * The seq of the run's last event in `agent_run_events`. Advanced in the
   * same transaction as the events by the step commit, whose CAS includes
   * it, so two commits cannot both append after the same seq.
   */
  @Column({ type: 'int', default: 0 })
  headSeq: number;

  /**
   * Durable runs step 3, leases (docs/design/durable-runs.md,
   * run-lease.ts). When the run next needs a worker: now for a run that
   * is going, the wake time of a sleep or a machine wait, null for a run
   * waiting on a person or finished. Set by writeRun from the status it
   * writes; the wake sweep nudges a run whose time has passed and that no
   * worker holds.
   */
  @Column({ type: 'timestamptz', nullable: true })
  nextWakeAt: Date | null;

  /**
   * The lease a worker holds the run by while it processes a step: a token
   * unique to that claim (worker and claim), and when it lapses unless
   * renewed. The step's writes are fenced on the token, so a worker whose
   * lease was taken over cannot write.
   */
  @Column({ type: 'varchar', length: 255, nullable: true })
  leaseOwner: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  leaseExpiresAt: Date | null;

  /** How many times the run was taken over from a worker whose lease lapsed. */
  @Column({ type: 'int', default: 0 })
  attempt: number;

  /**
   * How many times in a row the step the run is at was taken over: back to
   * 0 when a step commits. The takeover that reaches RUN_MAX_TAKEOVERS
   * fails the run instead of starting the step again (run-lease.ts).
   */
  @Column({ type: 'int', default: 0 })
  takeovers: number;

  @Column({ type: 'json', nullable: true })
  metadata: Record<string, any>;

  /**
   * When a scheduled run's result was handed on to the channel or webhook
   * its schedule named (AgentSchedulerService.deliverScheduledRun). Claimed
   * before the post, so a run finished twice is posted once.
   */
  @Column({ type: 'timestamptz', nullable: true })
  deliveredAt: Date | null;

  /**
   * Where the run's result is POSTed when it ends (completed, failed,
   * cancelled, timed out), given by whoever started it through the API
   * (`callbackUrl` on POST /agents/:id/runs; run-callback.service.ts).
   * Claimed through `deliveredAt`, so it is posted once. Not selected by
   * default: the URL may carry the receiver's own token (n8n's resume URL
   * does), so it is not read back with the run.
   */
  @Column({ type: 'text', nullable: true, select: false })
  callbackUrl?: string | null;

  @Column({ type: 'json', nullable: true })
  limits: {
    maxSteps?: number;
    maxDurationMs?: number;
    /** In the organization's currency (run-limits.ts organizationCurrency). */
    maxCostCents?: number;
    /** Limits in other currencies, cents of each (common/cost-caps.ts). */
    maxCostCentsByCurrency?: Record<string, number>;
    /** Only these currencies: what a child run carries from its parent. */
    costCurrencies?: string[];
    maxTokens?: number;
    maxToolCalls?: number;
    maxRecursionDepth?: number;
    truncationPolicy?: 'drop_oldest' | 'summarise' | 'fail';
    toolErrorRetries?: number;
    toolErrorFeedback?: 'full' | 'summarised' | 'suppressed';
  };

  @Column({ nullable: true })
  parentRunId: string;

  /**
   * Zone-aware on purpose. A bare `timestamp` is read back in the Node
   * process's local zone, which made every run look hours old on a host
   * that was not UTC and broke the wall-clock budget in checkRunLimits.
   */
  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;

  @ManyToOne(() => Agent, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'agentId' })
  agent: Agent;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organizationId' })
  organization: Organization;

  @ManyToOne(() => Conversation, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'conversationId' })
  conversation: Conversation;

  // Helper methods
  isRunning(): boolean {
    return this.status === AgentRunStatus.RUNNING;
  }

  isCompleted(): boolean {
    return this.status === AgentRunStatus.COMPLETED;
  }

  isDone(): boolean {
    return [AgentRunStatus.COMPLETED, AgentRunStatus.FAILED, AgentRunStatus.CANCELLED, AgentRunStatus.TIMEOUT].includes(this.status);
  }

  getDurationInSeconds(): number {
    return Math.round(this.executionTime / 1000);
  }
}
