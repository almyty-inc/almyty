import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { Conversation } from '../../entities/conversation.entity';
import { LlmProvider } from '../../entities/llm-provider.entity';
import { Costs, parseCosts } from '../../common/money';
import { addToCostsColumnSql } from '../../common/cost-sql';

/**
 * Atomic counter bumps for session and provider rows. Both methods
 * are extracted from LlmChatHelper so the chat path can stay
 * focused on request shape, retries and dispatch.
 *
 * `cost` is cents of USD (the older totalCost columns); `costs` is the
 * call's price per currency in whole units (common/money.ts), added to
 * the row's `costs` map by one atomic statement right after the counters.
 */
@Injectable()
export class LlmStatsHelper {
  constructor(
    @InjectRepository(Conversation)
    private readonly conversationRepository: Repository<Conversation>,
    @InjectRepository(LlmProvider)
    private readonly llmProviderRepository: Repository<LlmProvider>,
  ) {}

  async bumpSessionStats(
    sessionId: string,
    delta: {
      inputTokens: number;
      outputTokens: number;
      cost: number;
      costs?: Costs | null;
      toolCall: boolean;
      toolCallSuccess: boolean;
    },
  ): Promise<void> {
    const input = Number(delta.inputTokens) || 0;
    const output = Number(delta.outputTokens) || 0;
    const cost = Number(delta.cost) || 0;
    // Before the counters: a row with no map yet starts from what it had (addToCostsColumnSql).
    await this.addCosts(this.conversationRepository, 'conversations', sessionId, delta.costs);
    await this.conversationRepository
      .createQueryBuilder()
      .update(Conversation)
      .set({
        messageCount: () => '"messageCount" + 1',
        totalInputTokens: () => `"totalInputTokens" + ${input}`,
        totalOutputTokens: () => `"totalOutputTokens" + ${output}`,
        totalCost: () => `"totalCost" + ${cost}`,
        toolCalls: delta.toolCall
          ? () => '"toolCalls" + 1'
          : () => '"toolCalls"',
        successfulToolCalls: delta.toolCall && delta.toolCallSuccess
          ? () => '"successfulToolCalls" + 1'
          : () => '"successfulToolCalls"',
        lastActivityAt: new Date(),
      })
      .where('id = :id', { id: sessionId })
      .execute();
  }
  /**
   * Atomic provider counter bump. Same pattern as session — a
   * single UPDATE with column expressions so concurrent chat calls
   * don't lose increments.
   */
  async bumpProviderStats(
    providerId: string,
    delta: { tokens: number; cost: number; costs?: Costs | null; success: boolean },
  ): Promise<void> {
    const tokens = Number(delta.tokens) || 0;
    const cost = Number(delta.cost) || 0;
    // Before the counters: a row with no map yet starts from what it had (addToCostsColumnSql).
    await this.addCosts(this.llmProviderRepository, 'llm_providers', providerId, delta.costs);
    await this.llmProviderRepository
      .createQueryBuilder()
      .update(LlmProvider)
      .set({
        totalRequests: () => '"totalRequests" + 1',
        successfulRequests: delta.success
          ? () => '"successfulRequests" + 1'
          : () => '"successfulRequests"',
        totalTokensUsed: () => `"totalTokensUsed" + ${tokens}`,
        totalCost: () => `"totalCost" + ${cost}`,
        lastRequestAt: new Date(),
        // A success is the only thing that can retire a lastError in the
        // UI; isHealthy stays a hard gate the health check owns.
        ...(delta.success ? { lastSuccessAt: new Date() } : {}),

      })
      .where('id = :id', { id: providerId })
      .execute();
  }

  /** The row's `costs` map grown by `costs`, in place (the column is never saved from memory). */
  private async addCosts(repo: Repository<any>, table: string, id: string | null | undefined, costs: Costs | null | undefined): Promise<void> {
    const map = parseCosts(costs);
    if (!id || Object.keys(map).length === 0 || typeof (repo as any).query !== 'function') return;
    await repo.query(addToCostsColumnSql(table), [JSON.stringify(map), id]);
  }
}
