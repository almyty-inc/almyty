import { AgentRuntimeBuilders, askFirstNote } from '../agent-runtime-builders';
import { BUILT_IN_TOOLS } from '../agent-runtime.service';

/**
 * A trial always-on agent called request_approval for a GitHub comment
 * whose tool was already on its ask-first list, so the owner approved the
 * same action twice. The model is now told which tools ask first on their
 * own, and that request_approval is not for them.
 */
describe('the model is told which tools ask first on their own', () => {
  const tools = [
    { id: 't-comment', name: 'create_comment', sideEffect: 'write' },
    { id: 't-label', name: 'add labels', sideEffect: 'write' },
    { id: 't-read', name: 'get_issue', sideEffect: 'read' },
  ];
  const alwaysOnRun = { metadata: { triggerType: 'always_on' } } as any;
  const chatRun = { metadata: { triggerType: 'chat' } } as any;

  it('act mode: names the ask-first tools on every run, and says not to call request_approval for them', () => {
    const agent = { alwaysOn: { enabled: true, actMode: 'act', askFirstToolIds: ['t-comment'] } } as any;
    for (const run of [alwaysOnRun, chatRun]) {
      const note = askFirstNote(agent, run, tools)!;
      expect(note).toContain('[ASKING FIRST]');
      expect(note).toContain('on their own: create_comment.');
      expect(note).not.toContain('add_labels');
      expect(note).toMatch(/Do not call request_approval for the same action/);
    }
  });

  it('propose mode on an always-on run: every tool that changes something, never a read-only one', () => {
    const agent = { alwaysOn: { enabled: true, actMode: 'propose', askFirstToolIds: [] } } as any;
    const note = askFirstNote(agent, alwaysOnRun, tools)!;
    expect(note).toContain('Every tool that changes something asks a person before it runs');
    expect(note).toContain('create_comment, add_labels.');
    expect(note).not.toContain('get_issue');
    // Propose mode holds always-on runs only (the gate's own rule), so a chat run is told nothing.
    expect(askFirstNote(agent, chatRun, tools)).toBeNull();
  });

  it('says nothing for an agent with no ask-first rule', () => {
    expect(askFirstNote({ alwaysOn: null } as any, alwaysOnRun, tools)).toBeNull();
    expect(askFirstNote({ alwaysOn: { actMode: 'act', askFirstToolIds: [] } } as any, alwaysOnRun, tools)).toBeNull();
  });

  it('a listed tool not offered in full (discover mode) is still covered in words', () => {
    const note = askFirstNote({ alwaysOn: { actMode: 'act', askFirstToolIds: ['t-elsewhere'] } } as any, chatRun, tools)!;
    expect(note).toContain('Some of your tools ask a person before they run, on their own.');
  });

  it('the note is in the system prompt beside the tools, and request_approval itself says it is not for them', async () => {
    const builders = new AgentRuntimeBuilders({ find: jest.fn(async () => []) } as any, { listActiveRules: jest.fn(async () => []) } as any);
    const agent = { id: 'a', instructions: 'Triage issues', alwaysOn: { enabled: true, actMode: 'act', askFirstToolIds: ['t-comment'] } } as any;
    const run = { id: 'r', organizationId: 'o', input: 'x', metadata: { triggerType: 'always_on' } } as any;
    const messages = await builders.buildMessages(agent, run, tools as any, '');
    const system = messages[0].content as string;
    expect(system.indexOf('[ASKING FIRST]')).toBeGreaterThan(system.indexOf('[AVAILABLE TOOLS]'));
    expect(BUILT_IN_TOOLS.request_approval.description).toMatch(/Not for a tool that already asks a person first/);
  });
});
