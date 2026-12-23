import { AgentRun, AgentRunStatus } from '../../../../entities/agent-run.entity';
import { Message } from '../../../../entities/message.entity';
import { Tool } from '../../../../entities/tool.entity';
import { fakeRepository } from '../../../../test/fake-repository';
import { carriedContextSummary } from '../../agent-context-compactor.helper';
import { AgentRuntimeBuilders } from '../../agent-runtime-builders';
import { actionsOf, leaveOutRuns, unfinishedWakesNote } from '../unfinished-wakes';

/**
 * Run bb646519 was woken by one pull request (#28) and went through #19,
 * #20 and #24-#27 first: wakes cancelled before it had left their requests
 * and plans in the standing thread, and it read them as work still to do.
 * A wake of the thread that was cancelled or failed is left out of what the
 * next wake reads, with a short note of what happened to it.
 */
describe('always on: a wake that did not finish is not carried into the next', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 23, 7, min));

  function msg(id: string, runId: string | null, role: string, content: string, min: number, extra: Partial<Message> = {}): Message {
    return Object.assign(new Message(), { id, conversationId: 'thread', runId, role, content, createdAt: at(min), ...extra });
  }

  describe('leaveOutRuns', () => {
    it("drops a run's messages, its opening request (saved with no run) included", () => {
      const history = [
        { id: 'a', runId: null },
        { id: 'b', runId: 'r-done' },
        { id: 'c', runId: null }, // opening request of r-cancelled
        { id: 'd', runId: 'r-cancelled' },
        { id: 'e', runId: 'r-cancelled' },
        { id: 'f', runId: null }, // opening request of the current run
        { id: 'g', runId: 'r-now' },
      ];
      expect(leaveOutRuns(history, new Set(['r-cancelled'])).map((m) => m.id)).toEqual(['a', 'b', 'f', 'g']);
    });

    it('changes nothing with nothing to leave out', () => {
      const history = [{ id: 'a', runId: 'r1' }];
      expect(leaveOutRuns(history, new Set())).toBe(history);
    });
  });

  it('names what a wake had done: tools that change something and ran, not reads, held or rejected calls', () => {
    const run = {
      steps: [
        { type: 'tool_call', input: { tool: 'pulls_get', toolId: 't-read' }, output: {} },
        { type: 'tool_call', input: { tool: 'create_review', toolId: 't-write' }, output: { id: 1 } },
        { type: 'tool_call', input: { tool: 'create_review', toolId: 't-write' }, output: { id: 2 } },
        { type: 'tool_call', input: { tool: 'merge', toolId: 't-merge' }, output: { status: 'rejected' } },
        { type: 'tool_call', input: { tool: 'close', toolId: 't-close' }, output: { status: 'waiting_approval' } },
        { type: 'tool_call', input: { tool: 'label', toolId: 't-label' }, error: 'refused' },
      ],
    } as unknown as AgentRun;
    expect(actionsOf(run, (id) => id !== 't-read')).toEqual(['create_review']);
  });

  it('the note is short: one line per wake, at most three, saying it is not to be picked up', () => {
    const runs = [1, 2, 3, 4].map((n) => ({
      id: `r${n}`,
      status: n === 4 ? AgentRunStatus.FAILED : AgentRunStatus.CANCELLED,
      createdAt: at(n),
      metadata: { wokenBy: `Woken by GitHub: pull request #${18 + n}` },
      actions: n === 4 ? ['create_review'] : [],
    }));
    const note = unfinishedWakesNote(runs as any)!;
    expect(note.split('\n')).toHaveLength(5);
    expect(note).toMatch(/^\[EARLIER WAKES THAT DID NOT FINISH\]/);
    expect(note).toMatch(/not yours to pick up: work on what woke you this time/);
    expect(note).not.toMatch(/#19/);
    expect(note).toMatch(/2026-12-23 07:02 UTC \(Woken by GitHub: pull request #20\): was cancelled before it finished\. It did nothing that changed anything\./);
    expect(note).toMatch(/#22\): failed before it finished\. Already done, do not do again: create_review\./);
    expect(unfinishedWakesNote([])).toBeNull();
  });

  describe('buildMessages on a standing thread', () => {
    function builders(seed: { messages: Message[]; runs: Partial<AgentRun>[]; tools?: Partial<Tool>[] }) {
      const messages = fakeRepository<Message>({ make: () => new Message(), seed: seed.messages });
      const runs = fakeRepository<AgentRun>({ make: () => new AgentRun(), seed: seed.runs as AgentRun[] });
      const tools = fakeRepository<Tool>({ make: () => new Tool(), seed: (seed.tools ?? []) as Tool[] });
      (messages as any).manager = { getRepository: (entity: any) => (entity === AgentRun ? runs : entity === Tool ? tools : messages) };
      const constraints = { listActiveRules: jest.fn(async () => []) };
      return new AgentRuntimeBuilders(messages as any, constraints as any);
    }

    const agent: any = { id: 'agent-1', name: 'PR review panel', instructions: 'Review pull requests.', modelConfig: {}, memoryConfig: {}, agentConfig: {} };

    const seed = () => ({
      messages: [
        msg('m1', null, 'user', 'Woken by GitHub: pull request #19', 1),
        msg('m2', 'r-cancelled', 'assistant', '', 2, { toolCalls: [{ id: 'tc1', name: 'pulls_get', parameters: { pull_number: 19 } }] as any }),
        msg('m3', 'r-cancelled', 'tool', '{"number":19}', 3, { toolCallId: 'tc1' }),
        msg('m4', null, 'user', 'Woken by GitHub: pull request #27', 4),
        msg('m5', 'r-failed', 'assistant', '', 5, { toolCalls: [{ id: 'tc2', name: 'create_review', parameters: { pull_number: 27 } }] as any }),
        msg('m6', 'r-failed', 'tool', '{"id":7}', 6, { toolCallId: 'tc2' }),
        msg('m7', null, 'user', 'Woken by GitHub: pull request #12', 7),
        msg('m8', 'r-done', 'assistant', 'Reviewed #12.', 8),
        msg('m9', 'r-now', 'user', 'Woken by GitHub: pull request #28', 9),
      ],
      runs: [
        { id: 'r-cancelled', organizationId: 'org-1', status: AgentRunStatus.CANCELLED, createdAt: at(1), metadata: { wokenBy: 'Woken by GitHub: pull request #19' }, steps: [] },
        {
          id: 'r-failed', organizationId: 'org-1', status: AgentRunStatus.FAILED, createdAt: at(4), metadata: { wokenBy: 'Woken by GitHub: pull request #27' },
          steps: [{ type: 'tool_call', input: { tool: 'create_review', toolId: 't-write' }, output: { id: 7 } }] as any,
        },
        { id: 'r-done', organizationId: 'org-1', status: AgentRunStatus.COMPLETED, createdAt: at(7), metadata: {}, steps: [] },
        { id: 'r-now', organizationId: 'org-1', status: AgentRunStatus.RUNNING, createdAt: at(9), metadata: { triggerType: 'always_on' }, steps: [] },
      ],
      tools: [{ id: 't-write', name: 'create_review', sideEffect: 'write' } as any],
    });

    it("leaves out the cancelled and failed wakes' messages and says what happened to them", async () => {
      const b = builders(seed());
      const run: any = { id: 'r-now', organizationId: 'org-1', conversationId: 'thread', metadata: { triggerType: 'always_on' }, input: 'Woken by GitHub: pull request #28' };
      const out = await b.buildMessages(agent, run, [], '', undefined);

      const history = out.slice(1).map((m: any) => m.content);
      expect(history).toEqual(['Woken by GitHub: pull request #12', 'Reviewed #12.', 'Woken by GitHub: pull request #28']);
      const system = out[0].content as string;
      expect(system).toMatch(/\[EARLIER WAKES THAT DID NOT FINISH\]/);
      expect(system).toMatch(/pull request #19\): was cancelled before it finished/);
      expect(system).toMatch(/pull request #27\): failed before it finished\. Already done, do not do again: create_review\./);
    });

    it('any other run reads its conversation whole', async () => {
      const b = builders(seed());
      const run: any = { id: 'r-now', organizationId: 'org-1', conversationId: 'thread', metadata: {}, input: 'hi' };
      const out = await b.buildMessages(agent, run, [], '', undefined);
      expect(out).toHaveLength(10);
      expect(out[0].content).not.toMatch(/EARLIER WAKES/);
    });
  });

  it("a wake does not start from the summary a cancelled or failed one left: it holds that run's unfinished plan", async () => {
    const summary = (text: string) => ({ coveredCount: 4, text, nextKey: 'k' });
    const runs = {
      find: jest.fn(async () => [
        { id: 'r-now', status: AgentRunStatus.RUNNING, workingMemory: {} },
        { id: 'r-failed', status: AgentRunStatus.FAILED, workingMemory: { contextSummary: summary('#26: COMMENT not yet posted') } },
        { id: 'r-cancelled', status: AgentRunStatus.CANCELLED, workingMemory: { contextSummary: summary('review #19 next') } },
        { id: 'r-done', status: AgentRunStatus.COMPLETED, workingMemory: { contextSummary: summary('Reviewed #12.') } },
      ]),
    };
    const carried = await carriedContextSummary(runs as any, { id: 'r-now', conversationId: 'thread', workingMemory: {} } as any);
    expect(carried?.text).toBe('Reviewed #12.');
  });
});
