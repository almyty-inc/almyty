import { readFileSync } from 'fs';
import { join } from 'path';

import { AgentRun, AgentRunStatus } from '../../../entities/agent-run.entity';
import { Message } from '../../../entities/message.entity';
import { fakeRepository } from '../../../test/fake-repository';
import { expectRunProjectionsHold, withRunEvents } from '../../../test/fake-run-events';
import { AgentRuntimeService } from '../agent-runtime.service';
import { AgentBuiltInToolsHelper } from '../agent-builtin-tools.helper';

/**
 * request_approval promises "on approval, this tool resolves with
 * { approved: true, decision_reason }", but the model only ever saw the
 * placeholder "Awaiting human approval": the approval did not even carry
 * the call's id, so nothing could be written back. Now the call id rides
 * along and the decision (approved or not, by whom, the note) replaces the
 * placeholder as the call's result.
 */
// Durable runs step 2: every run write in this file folds into its row.
expectRunProjectionsHold();

describe('request_approval: the decision reaches the model', () => {
  function runtimeWith(messages: ReturnType<typeof fakeRepository<Message>>, run: Partial<AgentRun>) {
    const runs = fakeRepository<AgentRun>({ make: () => new AgentRun(), seed: [{ headSeq: 0, steps: [], ...run } as AgentRun] });
    // Writes to the run land with their events (run-event-writer.ts).
    const events = withRunEvents(runs);
    const users = { findOne: jest.fn(async () => ({ id: 'u-ana', firstName: 'Ana', lastName: 'Lind', email: 'ana@example.com' })) };
    (messages as any).manager = { getRepository: () => users };
    const svc: any = Object.create(AgentRuntimeService.prototype);
    Object.assign(svc, {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      runRepository: runs,
      messageRepository: messages,
      runtimeQueue: { add: jest.fn() },
      workspaceRepository: fakeRepository({ seed: [] }),
      events: { emitEvent: jest.fn() },
    });
    return { svc, runs, users, events };
  }

  const placeholder = () => {
    const msg = Message.createToolResultMessage('conv-1', 'tc-1', 'Awaiting human approval (id=a1). Run paused; will resume after approve/reject.');
    msg.runId = 'run-1';
    return msg;
  };

  it('replaces "Awaiting human approval" with who approved and their note, and resumes', async () => {
    const messages = fakeRepository<Message>({ make: () => new Message(), seed: [placeholder()], idPrefix: 'm' });
    const { svc, runs, events } = runtimeWith(messages, { id: 'run-1', conversationId: 'conv-1', status: AgentRunStatus.WAITING_APPROVAL });

    await svc.handleApprovalDecided({
      id: 'a1', runId: 'run-1', status: 'approved', decidedBy: 'u-ana', decisionReason: 'Customer is on the gold plan', toolCallId: 'tc-1', payload: null,
    });

    const [result] = await messages.find({ where: { toolCallId: 'tc-1' } });
    expect(JSON.parse(result.content as string)).toEqual({
      approved: true,
      status: 'approved',
      decided_by: 'Ana Lind',
      decision_reason: 'Customer is on the gold plan',
    });
    expect((await runs.findOne({ where: { id: 'run-1' } }))!.status).toBe(AgentRunStatus.RUNNING);
    // The decision is on the run's log, with the resume it caused.
    const log = events.rows('run-1');
    expect(log.map((e) => e.type)).toEqual(['run_started', 'approval_decided', 'status_changed', 'step_committed']);
    // Whoever follows the run live learns it is working again.
    expect(svc.events.emitEvent).toHaveBeenCalledWith('run-1', 'approval.decided', { status: 'approved', resumed: true });
    expect(log[1].payload).toEqual({
      approvalId: 'a1', kind: 'run', status: 'approved', decidedBy: 'u-ana', decisionReason: 'Customer is on the gold plan', toolCallId: 'tc-1',
    });
    expect(runs.row('run-1')!.headSeq).toBe(4);
  });

  it('a rejection goes back to the agent with who and their note, and the run carries on', async () => {
    // Run 16cf7e67 was cancelled outright by a rejection whose note said
    // what to do instead. A rejection is the call's result; the run resumes.
    const messages = fakeRepository<Message>({ make: () => new Message(), seed: [placeholder()], idPrefix: 'm' });
    const { svc, runs, events } = runtimeWith(messages, { id: 'run-1', conversationId: 'conv-1', status: AgentRunStatus.WAITING_APPROVAL });

    await svc.handleApprovalDecided({
      id: 'a1', runId: 'run-1', status: 'rejected', decidedBy: 'u-ana', decisionReason: 'Leave #26 to its own team', toolCallId: 'tc-1', payload: null,
    });

    const [result] = await messages.find({ where: { toolCallId: 'tc-1' } });
    const told = JSON.parse(result.content as string);
    expect(told).toMatchObject({ approved: false, status: 'rejected', decided_by: 'Ana Lind', decision_reason: 'Leave #26 to its own team' });
    expect(told.message).toMatch(/^Rejected by Ana Lind: Leave #26 to its own team\. This action was not done\./);
    expect((await runs.findOne({ where: { id: 'run-1' } }))!.status).toBe(AgentRunStatus.RUNNING);
    expect(svc.runtimeQueue.add).toHaveBeenCalledTimes(1);
    expect(svc.events.emitEvent).toHaveBeenCalledWith('run-1', 'approval.decided', { status: 'rejected', resumed: true });
    expect(svc.events.emitEvent).not.toHaveBeenCalledWith('run-1', 'run.cancelled', expect.anything());
    const log = events.rows('run-1');
    expect(log.find((e) => e.type === 'approval_decided')!.payload).toMatchObject({ approvalId: 'a1', kind: 'run', status: 'rejected', decisionReason: 'Leave #26 to its own team' });
  });

  it('"Reject and stop run" records the rejection and cancels the run', async () => {
    const messages = fakeRepository<Message>({ make: () => new Message(), seed: [placeholder()], idPrefix: 'm' });
    const { svc, runs, events } = runtimeWith(messages, { id: 'run-1', conversationId: 'conv-1', organizationId: 'org-1', status: AgentRunStatus.WAITING_APPROVAL });
    svc.approvals = { closeForRun: jest.fn(async () => undefined) };

    await svc.handleApprovalDecided({
      id: 'a1', runId: 'run-1', status: 'rejected', decidedBy: 'u-ana', decisionReason: 'Too large', toolCallId: 'tc-1', payload: { _stopRun: true },
    });

    const [result] = await messages.find({ where: { toolCallId: 'tc-1' } });
    expect(JSON.parse(result.content as string)).toMatchObject({ approved: false, decided_by: 'Ana Lind', decision_reason: 'Too large' });
    expect((await runs.findOne({ where: { id: 'run-1' } }))!.status).toBe(AgentRunStatus.CANCELLED);
    const log = events.rows('run-1');
    expect(log.find((e) => e.type === 'approval_decided')!.payload).toMatchObject({ approvalId: 'a1', kind: 'run', status: 'rejected', stopRun: true });
    expect(log.find((e) => e.type === 'step_committed')!.payload).toMatchObject({ status: AgentRunStatus.CANCELLED, error: 'approval rejected: Too large' });
    // Anything else the run waited on is closed with it.
    expect(svc.approvals.closeForRun).toHaveBeenCalledWith('run-1', 'org-1', 'u-ana');
    // The run's live stream ends with why, so a waiting web chat visitor is told.
    expect(svc.events.emitEvent).toHaveBeenCalledWith('run-1', 'run.cancelled', {
      error: 'approval rejected: Too large',
      reasonCode: 'APPROVAL_REJECTED',
    });
    expect(svc.runtimeQueue.add).not.toHaveBeenCalled();
  });

  it('a rejected held tool call resumes the run, so the step tells the model and does not make the call', async () => {
    const messages = fakeRepository<Message>({ make: () => new Message(), seed: [], idPrefix: 'm' });
    const { svc, runs } = runtimeWith(messages, { id: 'run-1', conversationId: 'conv-1', status: AgentRunStatus.WAITING_APPROVAL });

    await svc.handleApprovalDecided({
      runId: 'run-1', status: 'rejected', decidedBy: 'u-ana', decisionReason: 'Not this PR', toolCallId: 'tc-1',
      payload: { tool: 'Create a review', parameters: { pull_number: 19 }, _gate: { kind: 'tool_call', toolId: 't-1' } },
    });

    // No decision written here: the step that resumes writes the call's one result.
    expect(await messages.find({ where: { toolCallId: 'tc-1' } })).toEqual([]);
    expect((await runs.findOne({ where: { id: 'run-1' } }))!.status).toBe(AgentRunStatus.RUNNING);
  });

  it('the resumed step answers a rejected held call with the rejection instead of making it', () => {
    const source = readFileSync(join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
    expect(source).toMatch(/decided\.status === 'rejected' \|\| decided\.status === 'expired'\)\) \{\s*await this\.tellHeldCallRefused\(run, call, decided\);\s*return;/);
  });

  it('an expired approval ends the live stream as expired', async () => {
    const messages = fakeRepository<Message>({ make: () => new Message(), seed: [placeholder()], idPrefix: 'm' });
    const { svc } = runtimeWith(messages, { id: 'run-1', conversationId: 'conv-1', status: AgentRunStatus.WAITING_APPROVAL });

    await svc.handleApprovalDecided({ id: 'a1', runId: 'run-1', status: 'expired', decisionReason: 'approval expired', toolCallId: 'tc-1', payload: null });

    expect(svc.events.emitEvent).toHaveBeenCalledWith('run-1', 'run.cancelled', { error: 'approval expired', reasonCode: 'APPROVAL_EXPIRED' });
  });

  it('a decision that arrives twice is written once', async () => {
    const messages = fakeRepository<Message>({ make: () => new Message(), seed: [placeholder()], idPrefix: 'm' });
    const { svc, runs, events } = runtimeWith(messages, { id: 'run-1', conversationId: 'conv-1', status: AgentRunStatus.WAITING_APPROVAL });
    const decision = { id: 'a1', runId: 'run-1', status: 'approved', decidedBy: 'u-ana', decisionReason: null, toolCallId: 'tc-1', payload: null };

    await svc.handleApprovalDecided(decision);
    const once = events.rows('run-1').length;
    await svc.handleApprovalDecided(decision);

    expect(events.rows('run-1')).toHaveLength(once);
    expect(svc.runtimeQueue.add).toHaveBeenCalledTimes(1);
    expect(runs.row('run-1')!.headSeq).toBe(once);
  });

  it('leaves a held tool call alone: its result is the call itself, run after the approval', async () => {
    // An ask-first or amount rule held the call (`_gate`); there is no
    // placeholder, and the call runs once approved. A decision written here
    // gave the call two results, and the model took the first for the outcome.
    const messages = fakeRepository<Message>({ make: () => new Message(), seed: [], idPrefix: 'm' });
    const { svc, runs } = runtimeWith(messages, { id: 'run-1', conversationId: 'conv-1', status: AgentRunStatus.WAITING_APPROVAL });

    await svc.handleApprovalDecided({
      runId: 'run-1', status: 'approved', decidedBy: 'u-ana', decisionReason: null, toolCallId: 'tc-1',
      payload: { tool: 'Creates an event', parameters: { summary: 'Kickoff' }, _gate: { kind: 'tool_call', toolId: 't-1' } },
    });

    expect(await messages.find({ where: { toolCallId: 'tc-1' } })).toEqual([]);
    expect((await runs.findOne({ where: { id: 'run-1' } }))!.status).toBe(AgentRunStatus.RUNNING);
  });

  it('the approval carries the call id it was asked from', async () => {
    const approvals = { create: jest.fn(async () => ({ id: 'a1' })) };
    const helper = new AgentBuiltInToolsHelper({} as any, {} as any, {} as any, approvals as any);
    const run: any = { id: 'run-1', organizationId: 'org-1', status: AgentRunStatus.RUNNING };

    await helper.executeBuiltInTool('request_approval', { reason: 'Refund 2,500', _toolCallId: 'tc-1' }, run, { id: 'agent-1', teamId: null } as any);

    expect(approvals.create).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-1', toolCallId: 'tc-1' }));
  });

  it('the step processor hands request_approval its call id', () => {
    const source = readFileSync(join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
    expect(source).toMatch(/toolCall\.name === 'request_approval'\s*\?\s*\{ \.\.\.\(toolCall\.parameters \|\| \{\}\), _toolCallId: toolCall\.id \}/);
  });

  it('the step request_approval stops on says the run waits for an approval, not for input', () => {
    // The web chat reads this to tell a visitor a person must approve
    // (visitor-reply-stream.ts); waiting_input said nothing of the kind.
    const source = readFileSync(join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
    expect(source).toMatch(/run\.status === AgentRunStatus\.WAITING_APPROVAL \? 'waiting_approval' : 'waiting_input'/);
    expect(source).toMatch(/emitEvent\(runId, 'step\.completed', \{ step: run\.currentStep, status: waitingOn \}\)/);
  });
});
