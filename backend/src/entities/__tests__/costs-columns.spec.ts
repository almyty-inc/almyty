import { getMetadataArgsStorage } from 'typeorm';

import { AgentExecution } from '../agent-execution.entity';
import { AgentRun } from '../agent-run.entity';
import { Conversation } from '../conversation.entity';
import { HostedModelCall } from '../hosted-model-call.entity';
import { LlmProvider } from '../llm-provider.entity';

/**
 * Where a run's spend per currency may be written (common/money.ts).
 *
 * A run's and an execution's `costs` go in the same fenced write as their
 * totalCost, so the column must be writable by that save. A conversation's
 * and a provider's `costs` are grown only by the atomic statement that
 * grows their totalCost (LlmStatsHelper), so an entity save of an older
 * in-memory row must never write them back: insert and update are off.
 */
describe('costs columns', () => {
  const column = (target: Function) => getMetadataArgsStorage().columns.find((c) => c.target === target && c.propertyName === 'costs');

  it.each([AgentRun, AgentExecution, HostedModelCall])('%p.costs is written with the row', (target) => {
    const c = column(target);
    expect(c?.options.type).toBe('jsonb');
    expect(c?.options.update).not.toBe(false);
    expect(c?.options.insert).not.toBe(false);
  });

  it.each([Conversation, LlmProvider])('%p.costs is never written by a save, only by its atomic increment', (target) => {
    const c = column(target);
    expect(c?.options.type).toBe('jsonb');
    expect(c?.options.update).toBe(false);
    expect(c?.options.insert).toBe(false);
  });

  it('nothing still declares the old nonUsdCost column', () => {
    expect(getMetadataArgsStorage().columns.filter((c) => c.propertyName === 'nonUsdCost')).toEqual([]);
  });
});
