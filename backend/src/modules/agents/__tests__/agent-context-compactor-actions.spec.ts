import { AgentContextCompactor, actionPredicate, actionsTaken, keyArguments, takenActionsSection, tagStoredMessage } from '../agent-context-compactor.helper';
import { AgentRun } from '../../../entities/agent-run.entity';

/**
 * A trial always-on agent re-labelled an issue and re-drafted a comment it
 * had already posted, after compaction took its context from 28 to 9
 * messages: the summary lost "already done". Compaction now keeps this
 * run's side-effecting calls, with their key arguments and result ids, word
 * for word beside the summary.
 */
describe('compaction keeps the actions already taken in the run', () => {
  const LONG = 'x'.repeat(3000);
  const run = (over: Partial<AgentRun> = {}): AgentRun =>
    ({ id: 'run-1', organizationId: 'org-1', userId: 'user-1', workingMemory: {}, createdAt: new Date('2026-12-22T10:00:00Z'), ...over } as AgentRun);
  const isAction = actionPredicate([
    { name: 'get_issue', sideEffect: 'read' },
    { name: 'add_labels', sideEffect: 'write' },
    { name: 'create_comment', sideEffect: 'write' },
  ]);
  const history = () => [
    { role: 'user', content: `Triage new issues ${LONG}` },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'get_issue', parameters: { owner: 'almyty-inc', repo: 'northwind-shop-demo', issue_number: 1 } }] },
    { role: 'tool', toolCallId: 'c1', content: JSON.stringify({ number: 1, title: 'Refund never arrived', body: LONG }) },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'add_labels', arguments: JSON.stringify({ owner: 'almyty-inc', repo: 'northwind-shop-demo', issue_number: 1, labels: ['bug', 'refunds'] }) }] },
    { role: 'tool', toolCallId: 'c2', content: JSON.stringify({ success: true, data: [{ name: 'bug' }] }) },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c3', name: 'create_comment', parameters: { owner: 'almyty-inc', repo: 'northwind-shop-demo', issue_number: 1, body: `Thanks for the report!\nWe are on it. ${LONG}` } }] },
    { role: 'tool', toolCallId: 'c3', content: JSON.stringify({ success: true, data: { id: 987654, html_url: 'https://github.com/almyty-inc/northwind-shop-demo/issues/1#issuecomment-987654' } }) },
    { role: 'assistant', content: `Done with issue 1. ${LONG}` },
    { role: 'user', content: 'next' },
    { role: 'assistant', content: 'ok' },
  ];

  it('lists only side-effecting calls, with key arguments and what names the result', () => {
    const actions = actionsTaken(history(), isAction);
    expect(actions).toEqual([
      { tool: 'add_labels', args: 'owner=almyty-inc, repo=northwind-shop-demo, issue_number=1, labels=[bug, refunds]' },
      {
        tool: 'create_comment',
        args: expect.stringMatching(/^owner=almyty-inc, repo=northwind-shop-demo, issue_number=1, body="Thanks for the report! We are on it\. x+…"$/),
        result: 'id 987654, html_url https://github.com/almyty-inc/northwind-shop-demo/issues/1#issuecomment-987654',
      },
    ]);
  });

  it('marks a failed call, reads call_tool by the tool it runs, and leaves out an earlier run\'s calls', () => {
    const old = { role: 'assistant', content: '', toolCalls: [{ id: 'o1', name: 'create_comment', parameters: { issue_number: 9 } }] };
    tagStoredMessage(old, { id: 'm-old', createdAt: '2026-12-21T09:00:00Z' });
    const msgs = [
      old,
      { role: 'assistant', content: '', toolCalls: [{ id: 'k1', name: 'call_tool', parameters: { name: 'create_comment', arguments: { issue_number: 2 } } }] },
      { role: 'tool', toolCallId: 'k1', content: JSON.stringify({ success: false, error: 'HTTP 403' }) },
      { role: 'assistant', content: '', toolCalls: [{ id: 'w1', name: 'wait', parameters: { seconds: 5 } }] },
    ];
    expect(actionsTaken(msgs, isAction, '2026-12-22T10:00:00Z')).toEqual([{ tool: 'create_comment', args: 'issue_number=2', failed: true }]);
    expect(keyArguments({ _gate: 'x', a: { b: { c: 1 }, d: 'two words' } })).toBe('a.d="two words"');
  });

  it('keeps the list in the compacted context, grows it on the next fold, and drops it in the next run', async () => {
    const compactor = new AgentContextCompactor({ chat: jest.fn() } as any);
    const r = run();
    const config = { enabled: true, strategy: 'truncate' as const, maxContextTokens: 500, keepRecentMessages: 2, isAction };
    const res = await compactor.compact([{ role: 'system', content: 'SYSTEM' }, ...history()], r, config, 'org-1');
    expect(res.compacted).toBe(true);
    const system = res.messages[0].content as string;
    expect(system).toContain('[ACTIONS ALREADY TAKEN IN THIS RUN]');
    expect(system).toContain('- add_labels(owner=almyty-inc, repo=northwind-shop-demo, issue_number=1, labels=[bug, refunds]) -> done');
    expect(system).toContain('- create_comment(owner=almyty-inc');
    expect(system).toContain('-> id 987654');
    expect(system).not.toContain('get_issue(');
    expect(r.workingMemory.contextSummary.actions).toHaveLength(2);
    expect(r.workingMemory.contextSummary.actionsRunId).toBe('run-1');

    // A later fold in the same run adds to it.
    const more = [
      ...history(),
      { role: 'assistant', content: '', toolCalls: [{ id: 'c4', name: 'add_labels', parameters: { issue_number: 2, labels: ['question'] } }] },
      { role: 'tool', toolCallId: 'c4', content: '{"success":true}' },
      { role: 'assistant', content: `Done with 2 ${LONG}` },
      { role: 'user', content: 'next' },
      { role: 'assistant', content: 'ok' },
    ];
    const again = await compactor.compact([{ role: 'system', content: 'SYSTEM' }, ...more], r, config, 'org-1');
    expect(r.workingMemory.contextSummary.actions.map((a: any) => a.args)).toEqual([
      expect.stringContaining('labels=[bug, refunds]'),
      expect.stringContaining('issue_number=1'),
      'issue_number=2, labels=[question]',
    ]);
    expect(again.messages[0].content).toContain('add_labels(issue_number=2, labels=[question])');

    // The summary carried into the next run of the thread carries no actions.
    const next = run({ id: 'run-2', workingMemory: { contextSummary: r.workingMemory.contextSummary } as any });
    const carried = await compactor.compact([{ role: 'system', content: 'SYSTEM' }, { role: 'user', content: 'hi' }], next, config, 'org-1');
    expect(carried.messages[0].content).not.toContain('ACTIONS ALREADY TAKEN');
    expect(takenActionsSection([])).toBe('');
  });
});
