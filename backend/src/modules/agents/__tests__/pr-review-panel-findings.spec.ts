import { readFileSync } from 'fs';
import { join } from 'path';

import { AgentRun, AgentRunStatus } from '../../../entities/agent-run.entity';
import { Message } from '../../../entities/message.entity';
import { Tool } from '../../../entities/tool.entity';
import { addSpend } from '../../../common/money';
import { fakeRepository } from '../../../test/fake-repository';
import { AbortedModelCallError } from '../../llm-providers/aborted-call';
import { AgentStepProcessor } from '../agent-step-processor';
import { CONTEXT_SUMMARY_ROLE, chargeRole } from '../autonomous-strategy.runner';
import { abortRunCalls, watchRunCancel, watchedCalls } from '../run-cancel-signal';

/** Findings from filming the always-on PR review panel (runs bb646519, 16cf7e67). */
describe('PR review panel findings', () => {
  function processor(s: Record<string, any>): any {
    const p: any = Object.create(AgentStepProcessor.prototype);
    p.s = { logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() }, emitEvent: jest.fn(), ...s };
    return p;
  }

  describe('a rejected held call goes back to the agent (16cf7e67)', () => {
    it('is not made: the model reads "Rejected by <person>: <note>" as its result, and the step says rejected', async () => {
      const messages = fakeRepository<Message>({ make: () => new Message(), seed: [], idPrefix: 'm' });
      const p = processor({ messageRepository: messages, deciderName: jest.fn(async () => 'Ava Chen') });
      const run: any = { id: 'run-1', conversationId: 'conv-1', currentStep: 4, steps: [] };
      const call = { toolCallId: 'tc-9', toolId: 't-review', toolName: 'github_create_review', parameters: { pull_number: 19 }, approvalId: 'a-1', rule: 'Ask first' };

      await p.tellHeldCallRefused(run, call, { status: 'rejected', decidedBy: 'u-ava', decisionReason: 'Not ours: #19 belongs to another team. Review #24.' });

      const [told] = await messages.find({ where: { toolCallId: 'tc-9' } });
      expect(told.content).toMatch(/^Rejected by Ava Chen: Not ours: #19 belongs to another team\. Review #24\. This action was not done\./);
      expect(told.runId).toBe('run-1');
      expect(run.steps[0]).toMatchObject({ type: 'tool_call', input: { tool: 'github_create_review', toolId: 't-review' }, output: { status: 'rejected', decidedBy: 'Ava Chen' } });
      expect(p.s.emitEvent).toHaveBeenCalledWith('run-1', 'tool.result', expect.objectContaining({ toolCallId: 'tc-9', success: false, decision: 'rejected' }));
    });
  });

  describe('cancel stops the model calls in flight', () => {
    it('abortRunCalls aborts the calls of that run in this process at once, and only those', () => {
      const a = watchRunCancel('run-a', async () => false, 60_000);
      const b = watchRunCancel('run-b', async () => false, 60_000);
      expect(watchedCalls('run-a')).toBe(1);
      expect(abortRunCalls('run-a')).toBe(1);
      expect(a.signal.aborted).toBe(true);
      expect(b.signal.aborted).toBe(false);
      a.stop();
      b.stop();
      expect(watchedCalls('run-a')).toBe(0);
    });

    it('a cancel in another process is seen by reading the run while the call runs', async () => {
      let over = false;
      const w = watchRunCancel('run-c', async () => over, 5);
      await new Promise((r) => setTimeout(r, 20));
      expect(w.signal.aborted).toBe(false);
      over = true;
      await new Promise((r) => setTimeout(r, 30));
      expect(w.signal.aborted).toBe(true);
      w.stop();
    });

    it('a call stopped by the cancel comes back with what it cost so far, not the whole call', async () => {
      const runs = fakeRepository<AgentRun>({ make: () => new AgentRun(), seed: [{ id: 'run-1', status: AgentRunStatus.RUNNING } as AgentRun] });
      const p = processor({ runRepository: runs });
      const spent = { cost: 0.004, costs: { USD: 0.004 }, tokens: 1300, inputTokens: 1200, outputTokens: 100 };
      const outcome = p.untilCancelled({ id: 'run-1' }, (signal: AbortSignal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new AbortedModelCallError(spent)))),
      );
      await runs.update({ id: 'run-1' }, { status: AgentRunStatus.CANCELLED });
      abortRunCalls('run-1');
      await expect(outcome).resolves.toEqual({ ok: false, spent });
      expect(watchedCalls('run-1')).toBe(0);
    });

    it('a call that fails for another reason still fails', async () => {
      const runs = fakeRepository<AgentRun>({ make: () => new AgentRun(), seed: [{ id: 'run-1', status: AgentRunStatus.RUNNING } as AgentRun] });
      const p = processor({ runRepository: runs });
      await expect(p.untilCancelled({ id: 'run-1' }, async () => { throw new Error('429'); })).rejects.toThrow('429');
      await expect(p.untilCancelled({ id: 'run-1' }, async () => 'answer')).resolves.toEqual({ ok: true, value: 'answer', aborted: false });
    });

    it('the step hands the signal to the model call and the compactor, and records only what the stopped call cost', () => {
      const source = readFileSync(join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
      expect(source).toMatch(/\{ \.\.\.chatRequest, currentTime: chatRequest\.currentTime \?\? true, signal \}/);
      expect(source).toMatch(/principalOfRun\(run\),\s*signal,\s*\),\s*\);/);
      expect(source).toMatch(/if \('spent' in called\) \{\s*addSpend\(run, called\.spent\);/);
      const runtime = readFileSync(join(__dirname, '..', 'agent-runtime.service.ts'), 'utf8');
      expect(runtime).toMatch(/run\.status = AgentRunStatus\.CANCELLED;[\s\S]{0,200}abortRunCalls\(run\.id\);/);
    });
  });

  describe('Cost by role adds up to the run (bb646519: rows $0.89, header $1.82)', () => {
    it('context summaries get a line of their own', () => {
      // bb646519's numbers: 8 main calls, 4 teammates, 6 compactions ($0.9276, 149,969 tokens).
      const run = { totalCost: 0, costs: {}, totalTokens: 0, metadata: {} } as unknown as AgentRun;
      const charge = (role: any, cost: number, tokens: number) => {
        addSpend(run, { cost, costs: { USD: cost } });
        chargeRole(run, role, { cost, costs: { USD: cost } }, tokens);
      };
      charge({ key: 'main', name: 'Main', purpose: 'main', kind: 'model' }, 0.788074, 345385);
      for (const [i, c] of [0.0037764, 0.067184, 0.0248149, 0.0063868].entries()) charge({ key: `teammate_${i + 1}`, name: `T${i}`, purpose: 'teammate', kind: 'model' }, c, 1000);
      for (const c of [0.279995, 0.172955, 0.191505, 0.06824, 0.11869, 0.09618]) charge(CONTEXT_SUMMARY_ROLE, c, 1000);

      const lines = Object.values(run.metadata!.roleCosts as Record<string, any>);
      const sum = lines.reduce((s, l) => s + l.cost, 0);
      expect(sum).toBeCloseTo(run.totalCost, 6);
      expect(run.totalCost).toBeCloseTo(1.8178011, 6);
      expect(run.metadata!.roleCosts.context_summary).toMatchObject({ name: 'Context summaries', purpose: 'summariser', calls: 6 });
    });

    it('both places compaction spends charge that line', () => {
      const source = readFileSync(join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
      // Each with the model that wrote the summary, for the line's model name.
      expect(source).toMatch(/addSpend\(run, folded\);\s*run\.totalTokens \+= folded\.tokens;\s*chargeRole\(run, CONTEXT_SUMMARY_ROLE, folded, folded\.tokens, 1, folded\.model\);/);
      expect(source).toMatch(/addSpend\(run, compacted\);\s*run\.totalTokens \+= compacted\.tokens;[\s\S]{0,200}chargeRole\(run, CONTEXT_SUMMARY_ROLE, compacted, compacted\.tokens, 1, compacted\.model\);/);
    });
  });

  describe('a run that stops on a limit keeps what it had done (bb646519)', () => {
    it('lists its calls that changed something and ran, with names for people', async () => {
      const tools = fakeRepository<Tool>({
        make: () => new Tool(),
        seed: [
          { id: 't-get', organizationId: 'org-1', name: 'github_issues_pulls_get', sideEffect: 'read', metadata: { displayName: 'Get a pull request' } },
          { id: 't-review', organizationId: 'org-1', name: 'github_issues_pulls_create_review', sideEffect: 'write', metadata: { displayName: 'Create a review for a pull request' } },
        ] as any,
      });
      const p = processor({ toolRepository: tools });
      const run: any = {
        organizationId: 'org-1',
        steps: [
          { type: 'tool_call', input: { tool: 'github_issues_pulls_get', toolId: 't-get' }, output: {}, timestamp: '2026-12-23T08:03:00Z' },
          { type: 'tool_call', input: { tool: 'github_issues_pulls_create_review', toolId: 't-review' }, output: { status: 'waiting_approval' }, timestamp: '2026-12-23T08:07:40Z' },
          { type: 'tool_call', input: { tool: 'github_issues_pulls_create_review', toolId: 't-review' }, output: { id: 6475572253 }, timestamp: '2026-12-23T08:13:19Z' },
        ],
      };
      const actions = await p.actionsTakenBy(run);
      expect(actions).toEqual([
        { tool: 'github_issues_pulls_create_review', toolId: 't-review', at: '2026-12-23T08:13:19Z', title: 'Create a review for a pull request' },
      ]);
    });

    it('both limit trips keep them on the run', () => {
      const source = readFileSync(join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
      expect(source.match(/limitTrip: (limitCheck|trip), actionsTaken: await this\.actionsTakenBy\(run\)/g)).toHaveLength(2);
    });
  });
});
