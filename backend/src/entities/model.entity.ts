import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { VersionedEntity } from 'typeorm-versions';
import { Organization } from './organization.entity';
import { LlmProvider } from './llm-provider.entity';

/**
 * A row in the model catalog: the machine-readable model card the router
 * reads. It describes something that can answer a chat request: a vendor
 * model behind an existing LlmProvider (including a `custom` provider for
 * a server someone runs by hand), or a version this organization deployed
 * itself.
 *
 * "Supported" is a property of this data, never of a code list: a model
 * is selectable when its card has a working dispatch path (the provider)
 * and that provider's key check has passed. Nothing else confers it.
 */

export type ModelPrivacyTier = 'local' | 'private_cloud' | 'public';
export type ModelStatus = 'active' | 'inactive' | 'error' | 'deploying';
export type ModelPricingSource =
  | 'feed:litellm'
  | 'feed:openrouter'
  | 'native'
  /** The vendor's published price list on its provider profile, in its own currency. */
  | 'vendor_list'
  | 'adapter'
  | 'manual'
  | 'unpriced';
export type ModelValidationStatus = 'never' | 'passed' | 'failed';

export interface ModelCapabilities {
  tools?: boolean;
  /** Takes images as input. From the price feed (LiteLLM supports_vision, OpenRouter input modalities) or set on the card. */
  vision?: boolean;
  /** Takes PDF documents as input. Same sources as vision (LiteLLM supports_pdf_input, OpenRouter's file modality). */
  pdfInput?: boolean;
  reasoning?: boolean;
  embedding?: boolean;
  structuredOutput?: boolean;
  /**
   * Answers a conversation in text. From the price feed's model kind
   * (LiteLLM `mode`: chat, completion, responses); false for a speech,
   * transcription, image, video, embedding or rerank model, which a model
   * picker then leaves out. Unset when no feed knows the model.
   */
  chat?: boolean;
  /**
   * This card can score a teacher-forced continuation and return per-token
   * logprobs, which is what the `decide` mode's logits path needs.
   *
   * Registry data, like every other entry here, and for the same reason:
   * the fact is a property of the endpoint behind this card, not of the
   * vendor on the front of it. One provider type serves both a hosted API
   * that cannot score and a vLLM box on the customer's own hardware that
   * can, so a list keyed on provider type would be wrong for one of them
   * whichever way it was written.
   *
   * Set by a scoring validation run against this card, never inferred.
   * Routing picks it up with no extra code because the policy filter
   * iterates whatever keys this interface declares, so a request may ask
   * for `capabilities: { scoring: true }` and get only cards that proved
   * it.
   */
  scoring?: boolean;
}

/** Dollars per million tokens. */
export interface ModelPricing {
  inPerMTok: number;
  outPerMTok: number;
  currency: string;
  /**
   * Input read from the vendor's prompt cache, per million tokens, when the
   * price feed has it (Anthropic: about a tenth of the input price).
   * Absent: cache reads are priced as input.
   */
  cacheReadPerMTok?: number;
  /** Input written to the prompt cache, per million tokens (Anthropic: about 1.25x input). Absent: priced as input. */
  cacheWritePerMTok?: number;
}

export interface ModelLatency {
  p50: number;
  p95: number;
  updatedAt: string;
}

@Entity('models')
@VersionedEntity()
@Index(['organizationId', 'status'])
@Index(['organizationId', 'providerId'])
// Unique, not merely indexed: two concurrent syncs both saw the vendor
// id missing from their own snapshot and both inserted it.
@Index(['organizationId', 'providerId', 'vendorModelId'], { unique: true })
// Postgres treats NULLs as distinct in a unique index, so the index
// above constrains nothing for an endpoint-only card (providerId is
// null). `register` dedupes those on (organizationId, name); this
// partial index is what makes that key hold under two concurrent
// POST /models for the same endpoint.
@Index('models_org_name_endpoint_uq', ['organizationId', 'name'], {
  unique: true,
  where: '"providerId" IS NULL',
})
export class Model {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  organizationId: string;

  @ManyToOne(() => Organization, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'organizationId' })
  organization: Organization;

  /** Human name shown in dropdowns. */
  @Column()
  name: string;

  /** The provider that dispatches calls for this card (the working dispatch path). */
  @Column({ type: 'uuid', nullable: true })
  providerId: string | null;

  @ManyToOne(() => LlmProvider, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'providerId' })
  provider: LlmProvider | null;

  /** Denormalised from the provider so the price feed can key on it without a join. */
  @Column({ type: 'varchar', nullable: true })
  providerType: string | null;

  /** The id the provider expects in the request, e.g. `claude-sonnet-5`. */
  @Column({ type: 'varchar' })
  vendorModelId: string;

  /** Filled by a deployment or a manual registration; null for vendor models. */
  @Column({ type: 'json', nullable: true })
  endpointRef: Record<string, any> | null;

  /** Base architecture family, e.g. `qwen3-14b`. */
  @Column({ type: 'varchar', nullable: true })
  base: string | null;

  @Column({ type: 'uuid', nullable: true })
  modelVersionId: string | null;

  @Column({ type: 'json', default: {} })
  capabilities: ModelCapabilities;

  @Column({ type: 'integer', nullable: true })
  contextLength: number | null;

  /** The most tokens the model writes in one reply, from the price feed (LiteLLM max_output_tokens, OpenRouter top_provider.max_completion_tokens). */
  @Column({ type: 'integer', nullable: true })
  maxOutputTokens: number | null;

  /** Effective price: the override when set, else the feed. */
  @Column({ type: 'json', nullable: true })
  pricing: ModelPricing | null;

  @Column({ type: 'varchar', default: 'unpriced' })
  pricingSource: ModelPricingSource;

  @Column({ type: 'timestamp', nullable: true })
  pricingFetchedAt: Date | null;

  /** What an operator typed; wins over the feed until cleared. */
  @Column({ type: 'json', nullable: true })
  pricingOverride: ModelPricing | null;

  @Column({ type: 'json', nullable: true })
  measuredLatencyMs: ModelLatency | null;

  @Column({ type: 'varchar', default: 'public' })
  privacyTier: ModelPrivacyTier;

  @Column({ type: 'varchar', nullable: true })
  region: string | null;

  @Column({ type: 'varchar', default: 'active' })
  status: ModelStatus;

  /** Whether the card is checked: its provider's key check passed (or, for an endpoint card, its own call); failed when the vendor said the model is gone. */
  @Column({ type: 'varchar', default: 'never' })
  validationStatus: ModelValidationStatus;

  @Column({ type: 'timestamp', nullable: true })
  lastValidatedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  lastValidationError: string | null;

  @Column({ type: 'json', nullable: true })
  metadata: Record<string, any> | null;

  @CreateDateColumn({ type: 'timestamp with time zone' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamp with time zone' })
  updatedAt: Date;

  /**
   * Not a column. Whether the connection serving this card allows it
   * (llm-providers/allowed-models.ts): false when the connection's owner
   * unticked it. The catalog and the router set it from the provider row
   * when they read cards; unset means nobody has said otherwise.
   */
  allowed?: boolean;

  /**
   * Usable: active, callable, checked, and not hidden by its connection.
   * A provider's models are checked
   * together when the provider's key check passes (the catalog writes
   * `validationStatus: passed` with `metadata.checkedBy: provider_check`),
   * and go back to waiting when the vendor later rejects the key. A model
   * the vendor answers MODEL_NOT_FOUND for is `failed` on its own. An
   * endpoint card with no provider is checked by its own call.
   */
  isSelectable(): boolean {
    return (
      this.status === 'active' &&
      !!(this.providerId || this.endpointRef) &&
      this.validationStatus === 'passed' &&
      this.allowed !== false
    );
  }

  effectivePricing(): ModelPricing | null {
    return this.pricingOverride ?? this.pricing;
  }
}
