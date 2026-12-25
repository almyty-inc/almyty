import { AgentRunStatus } from '../../entities/agent-run.entity';
import { agentRunToTask, FAILED_STATUS_TEXT, mapRunStatusToTaskState } from './a2a-task.mapper';

/**
 * What an outside caller of an A2A channel is shown of a run: the agent's
 * answer and the task's state, never the provider's internals. The cases
 * come from a supplier's trade desk answering a buyer's purchasing agent,
 * where a discount waited for a person on the supplier's side.
 */

const run = (overrides: Record<string, any> = {}): any => ({
  id: '00000000-0000-0000-0000-0000000000aa',
  agentId: 'agent-secret-id',
  organizationId: 'org-1',
  conversationId: '00000000-0000-0000-0000-0000000000cc',
  status: AgentRunStatus.RUNNING,
  output: null,
  error: null,
  metadata: { model: 'claude-sonnet-5-6' },
  totalCost: 0.05612,
  totalTokens: 20224,
  executionTime: 17000,
  createdAt: new Date('2026-12-23T01:13:00.000Z'),
  updatedAt: new Date('2026-12-23T01:14:21.000Z'),
  ...overrides,
});

const toolTurns: any[] = [
  { id: 'u1', role: 'user', type: 'text', content: '40 x Brew 2 at 5% off, by 9 Jan?' },
  { id: 'a1', role: 'assistant', type: 'text', content: 'Checking terms.', toolCalls: [{ id: 't1', name: 'get_trade_terms', parameters: {} }] },
  { id: 't1r', role: 'tool', type: 'tool_result', content: '{"note":"Managers usually agree up to 5%"}', toolCallId: 't1' },
  { id: 'a2', role: 'assistant', type: 'tool_call', content: '{"name":"prepare_trade_quote","arguments":{"discount_percent":5}}' },
];

describe('agentRunToTask: what an A2A caller sees', () => {
  it('keeps tool calls, tool results, cost, tokens, model and agent id out of every part of the task', () => {
    const states = [
      run({ status: AgentRunStatus.RUNNING }),
      run({ status: AgentRunStatus.WAITING_APPROVAL }),
      run({ status: AgentRunStatus.COMPLETED, output: 'Quote NWQ-1: 40 x £87.40.' }),
      run({ status: AgentRunStatus.FAILED, error: 'prepare_trade_quote: HTTP 500 from https://internal.northwind/quotes' }),
    ];
    for (const r of states) {
      const wire = JSON.stringify(agentRunToTask(r, toolTurns, { providerName: 'Northwind' }));
      for (const leak of ['Managers usually agree', 'prepare_trade_quote', 'get_trade_terms', 'Checking terms', '0.05612', '20224', 'claude-sonnet', 'agent-secret-id', 'internal.northwind', 'totalCost']) {
        expect(wire).not.toContain(leak);
      }
    }
  });

  it('a run waiting for a provider-side approval is WORKING, with a plain message naming who approves', () => {
    expect(mapRunStatusToTaskState(AgentRunStatus.WAITING_APPROVAL)).toBe('TASK_STATE_WORKING');
    const task = agentRunToTask(run({ status: AgentRunStatus.WAITING_APPROVAL, output: 'draft' }), [], { providerName: 'Northwind' });
    expect(task.status.state).toBe('TASK_STATE_WORKING');
    expect(task.status.message?.role).toBe('ROLE_AGENT');
    expect(task.status.message?.parts).toEqual([{ text: 'Waiting for approval from the Northwind team' }]);
    expect(task.artifacts).toBeUndefined();
    expect(agentRunToTask(run({ status: AgentRunStatus.WAITING_APPROVAL }), []).status.message?.parts).toEqual([
      { text: 'Waiting for approval from the agent’s owner' },
    ]);
  });

  it('approved and resumed, the task is WORKING again with no stale message; then COMPLETED with the answer', () => {
    const resumed = agentRunToTask(run({ status: AgentRunStatus.RUNNING }), [], { providerName: 'Northwind' });
    expect(resumed.status.state).toBe('TASK_STATE_WORKING');
    expect(resumed.status.message).toBeUndefined();
    const done = agentRunToTask(run({ status: AgentRunStatus.COMPLETED, output: 'Quote NWQ-1.' }), [], { providerName: 'Northwind' });
    expect(done.status.state).toBe('TASK_STATE_COMPLETED');
    expect(done.status.message?.parts).toEqual([{ text: 'Quote NWQ-1.' }]);
    expect(done.artifacts?.[0].parts).toEqual([{ text: 'Quote NWQ-1.' }]);
  });

  it('a rejection that stopped the run is REJECTED, without the approver note', () => {
    const task = agentRunToTask(
      run({ status: AgentRunStatus.CANCELLED, error: 'approval rejected: never above 3% for a new account' }),
      [],
      { providerName: 'Northwind' },
    );
    expect(task.status.state).toBe('TASK_STATE_REJECTED');
    expect(task.status.message?.parts).toEqual([{ text: 'Declined by the Northwind team.' }]);
    expect(JSON.stringify(task)).not.toContain('3%');
    expect(task.artifacts).toBeUndefined();
  });

  it('an approval nobody decided in time is CANCELED with a plain message', () => {
    const task = agentRunToTask(run({ status: AgentRunStatus.CANCELLED, error: 'approval expired' }), [], { providerName: 'Northwind' });
    expect(task.status.state).toBe('TASK_STATE_CANCELED');
    expect(task.status.message?.parts).toEqual([{ text: 'Stopped: nobody from the Northwind team approved this in time.' }]);
  });

  it('a task the caller cancelled stays CANCELED with no message', () => {
    const task = agentRunToTask(run({ status: AgentRunStatus.CANCELLED, error: 'cancelled' }), []);
    expect(task.status.state).toBe('TASK_STATE_CANCELED');
    expect(task.status.message).toBeUndefined();
  });

  it('a failed run says so plainly, never with its error text', () => {
    for (const status of [AgentRunStatus.FAILED, AgentRunStatus.TIMEOUT]) {
      const task = agentRunToTask(run({ status, error: 'Run spend cap of $0.50 reached' }), []);
      expect(task.status.state).toBe('TASK_STATE_FAILED');
      expect(task.status.message?.parts).toEqual([{ text: FAILED_STATUS_TEXT }]);
    }
  });

  it('the question a run waits on reaches the caller as INPUT_REQUIRED', () => {
    const task = agentRunToTask(run({ status: AgentRunStatus.WAITING_INPUT, output: 'Which warehouse?' }), []);
    expect(task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    expect(task.status.message?.parts).toEqual([{ text: 'Which warehouse?' }]);
  });
});
