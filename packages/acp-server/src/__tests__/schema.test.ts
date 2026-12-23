/**
 * Every session/update the event mapper can produce conforms to the
 * official ACP v1 schema (@agentclientprotocol/sdk schema/v1/schema.json),
 * and the checker itself catches the shapes this server used to send.
 */
import { describe, it, expect } from 'vitest';
import { schemaErrors, ev } from './fake-client.js';
import { toSpecUpdate, authMethods } from '../agent.js';
import { buildPlanFromPipeline, mapStreamEvent, type SessionUpdatePayload } from '../events.js';

const notification = (update: SessionUpdatePayload) => ({ sessionId: 's1', update: toSpecUpdate(update) });

const EVENTS = [
  { event: 'node.started', data: { nodeId: 'n1', nodeType: 'llm_call', label: 'Draft', input: { q: 1 } } },
  { event: 'node.started', data: { nodeId: 'n2', nodeType: 'tool_call', toolName: 'get_orders', input: '{"id":3}' } },
  { event: 'node.output', data: { nodeId: 'n1', nodeType: 'llm_call', output: 'Hello' } },
  { event: 'node.completed', data: { nodeId: 'n2', output: { rows: [1, 2] } } },
  { event: 'node.error', data: { nodeId: 'n2', error: 'Timeout' } },
  { event: 'token', data: { token: 'Hi' } },
  { event: 'thinking', data: { text: 'Hmm' } },
  ev('tool.started', { toolCallId: 't1', tool: 'env_shop_shell_exec', params: { cmd: 'ls' } }),
  ev('tool.result', { toolCallId: 't1', success: true, content: 'a\nb' }),
  ev('tool.result', { toolCallId: 't1', success: false, error: 'denied' }),
  ev('tool.error', { toolCallId: 't1', message: 'boom' }),
  ev('tool.result', { toolCallId: 't1', status: 'waiting' }),
  ev('tool.result', { toolCallId: 't1', status: 'ok', result: '{"rows":2}', truncated: false }),
  ev('tool.started', { toolCallId: 't2', tool: 'get_orders', arguments: { id: 3 } }),
  ev('run.failed', { error: { message: 'Provider down' } }),
  { event: 'execution.completed', data: { output: { text: 'done' } } },
];

describe('ACP schema conformance', () => {
  it('every update the mapper makes is a valid SessionNotification', () => {
    const updates = EVENTS.flatMap((e) => mapStreamEvent(e as any));
    expect(updates.length).toBeGreaterThan(10);
    for (const u of updates) expect(schemaErrors('SessionNotification', notification(u))).toBeNull();
  });

  it('a plan is valid, and replayed history chunks are too', () => {
    const plan = buildPlanFromPipeline([
      { id: 'a', type: 'input' },
      { id: 'b', type: 'condition', label: 'Check' },
      { id: 'c', type: 'transform' },
    ]);
    expect(plan.entries).toEqual([
      { content: 'Check', priority: 'medium', status: 'pending' },
      { content: 'Transform', priority: 'low', status: 'pending' },
    ]);
    expect(schemaErrors('SessionNotification', notification(plan))).toBeNull();
    expect(schemaErrors('SessionNotification', notification({ type: 'user_message_chunk', text: 'hi' }))).toBeNull();
  });

  it('the auth methods are valid', () => {
    for (const m of authMethods()) expect(schemaErrors('AuthMethod', m)).toBeNull();
  });

  it('the checker refuses what this server used to send', () => {
    const old = { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'error', content: 'boom', error: 'boom' };
    expect(schemaErrors('SessionNotification', { sessionId: 's1', update: old })).not.toBeNull();
    const oldStatus = { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'x', status: 'running' };
    expect(schemaErrors('SessionNotification', { sessionId: 's1', update: oldStatus })).not.toBeNull();
    const oldPlan = { sessionUpdate: 'plan', entries: [{ title: 'x', priority: 'high', status: 'todo' }] };
    expect(schemaErrors('SessionNotification', { sessionId: 's1', update: oldPlan })).not.toBeNull();
    expect(schemaErrors('PromptResponse', { stopReason: 'error' })).not.toBeNull();
  });
});

describe('the run events as the backend sends them now', () => {
  it('a call announced with its arguments, a result preview, an error status, and a call that waits', () => {
    expect(mapStreamEvent(ev('tool.started', { toolCallId: 't1', tool: 'editor_read_file', arguments: { path: 'src/a.ts' } }) as any)).toEqual([
      // An editor tool starts pending: the editor moves it on once the user allows it.
      { type: 'tool_call', toolCallId: 't1', title: 'Read src/a.ts', kind: 'read', status: 'pending', rawInput: { path: 'src/a.ts' } },
    ]);
    expect(mapStreamEvent(ev('tool.result', { toolCallId: 't1', status: 'ok', result: 'hi' }) as any)).toEqual([
      { type: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'hi' } }] },
    ]);
    expect(mapStreamEvent(ev('tool.result', { toolCallId: 't1', status: 'error', error: 'nope' }) as any)[0]).toMatchObject({ status: 'failed' });
    expect(mapStreamEvent(ev('tool.result', { toolCallId: 't1', status: 'waiting' }) as any)).toEqual([{ type: 'tool_call_update', toolCallId: 't1', status: 'pending' }]);
  });
});
