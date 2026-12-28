import { BadRequestException } from '@nestjs/common';

import { AgentExecutionController } from '../agent-execution.controller';
import { inputWithAttachmentLines, invokeAttachments } from '../invoke-attachments';

/**
 * Try it and the Run panel attach files to an autonomous run. A channel
 * (hosted chat, Slack) could send the agent a PDF; the dashboard could
 * only paste its text. The invoke now takes the ids `POST /files/upload`
 * gave, checks each is the caller's own unsent upload, and hands the files
 * to the run the way a channel does.
 */
const scope = { organizationId: 'org-1', userId: 'user-1', agentId: 'agent-1' };
const file = (over: Record<string, unknown> = {}) => ({
  id: 'f1',
  organizationId: 'org-1',
  uploadedBy: 'user-1',
  agentId: 'agent-1',
  runId: null,
  conversationId: null,
  name: 'northgate-fulfilment-agreement.pdf',
  mimeType: 'application/pdf',
  size: 48_000,
  extractedText: 'Clause 6.1 Provider may use sub-processors at its discretion.',
  ...over,
});
const repo = (rows: any[]) => ({ find: jest.fn(async () => rows), update: jest.fn(async () => ({})) });

describe('files attached to a dashboard run', () => {
  it('become a line and a file reference each, as a channel sends them', async () => {
    const sent = await invokeAttachments(repo([file()]) as any, scope, ['f1']);
    expect(sent.fileIds).toEqual(['f1']);
    expect(sent.lines).toEqual(['[Attachment: northgate-fulfilment-agreement.pdf (application/pdf, 47 KB)]']);
    expect(sent.parts).toEqual([
      {
        type: 'file',
        fileId: 'f1',
        mimeType: 'application/pdf',
        name: 'northgate-fulfilment-agreement.pdf',
        size: 48_000,
        text: 'Clause 6.1 Provider may use sub-processors at its discretion.',
      },
    ]);
  });

  it('nothing attached reads nothing', async () => {
    const files = repo([]);
    expect(await invokeAttachments(files as any, scope, undefined)).toEqual({ lines: [], parts: [], fileIds: [] });
    expect(files.find).not.toHaveBeenCalled();
  });

  it.each([
    ['someone else uploaded', { uploadedBy: 'user-2' }],
    ['was sent with another run', { runId: 'run-9' }],
    ['is filed under a conversation', { conversationId: 'conv-1' }],
    ['was uploaded for another agent', { agentId: 'agent-2' }],
  ])('refuses the lot when one file %s', async (_why, over) => {
    await expect(invokeAttachments(repo([file(over)]) as any, scope, ['f1'])).rejects.toThrow(BadRequestException);
  });

  it('refuses an id that is not found in the organization', async () => {
    await expect(invokeAttachments(repo([file()]) as any, scope, ['f1', 'f2'])).rejects.toThrow('An attachment was not found. Upload it again.');
  });

  it('takes a file uploaded for no particular agent', async () => {
    const sent = await invokeAttachments(repo([file({ agentId: null })]) as any, scope, ['f1']);
    expect(sent.fileIds).toEqual(['f1']);
  });

  it('adds the lines to the message, in either shape of input', () => {
    expect(inputWithAttachmentLines('Review it', ['[Attachment: a.pdf]'])).toBe('Review it\n\n[Attachment: a.pdf]');
    expect(inputWithAttachmentLines({ message: 'Review it' }, ['[Attachment: a.pdf]'])).toEqual({ message: 'Review it\n\n[Attachment: a.pdf]' });
    const input = { message: 'x' };
    expect(inputWithAttachmentLines(input, [])).toBe(input);
  });
});

describe('POST /agents/:id/invoke with attachments', () => {
  function controller(files: ReturnType<typeof repo>) {
    const startRun = jest.fn(async () => ({ id: 'run-1', conversationId: 'conv-1', mode: 'autonomous', status: 'running' }));
    const agent = { id: 'agent-1', mode: 'autonomous', status: 'active' };
    const c = new AgentExecutionController(
      { getAgent: jest.fn(async () => agent) } as any,
      { execute: jest.fn() } as any,
      { startRun, executionAccess: { assertCanExecute: jest.fn(async () => undefined) } } as any,
      files as any,
    );
    return { c, startRun };
  }
  const req = { user: { currentOrganizationId: 'org-1', sub: 'user-1' } };

  it('starts the run with the files on its first message and files them under the run', async () => {
    const files = repo([file()]);
    const { c, startRun } = controller(files);
    await c.invokeAgent('agent-1', { input: { message: 'Review it' }, attachments: ['f1'], metadata: { source: 'try_it' } } as any, req);
    const [, , , input, options] = startRun.mock.calls[0] as any[];
    expect(input).toEqual({ message: 'Review it\n\n[Attachment: northgate-fulfilment-agreement.pdf (application/pdf, 47 KB)]' });
    expect(options.attachments).toEqual([expect.objectContaining({ type: 'file', fileId: 'f1', mimeType: 'application/pdf' })]);
    expect(options.metadata).toEqual({ source: 'try_it' });
    expect(files.update).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-1' }), { runId: 'run-1', conversationId: 'conv-1' });
  });

  it('starts nothing when an attachment is not the caller\'s', async () => {
    const { c, startRun } = controller(repo([file({ uploadedBy: 'user-2' })]));
    await expect(c.invokeAgent('agent-1', { input: { message: 'Review it' }, attachments: ['f1'] } as any, req)).rejects.toMatchObject({ status: 400 });
    expect(startRun).not.toHaveBeenCalled();
  });

  it('a run with no attachments starts as before', async () => {
    const files = repo([]);
    const { c, startRun } = controller(files);
    await c.invokeAgent('agent-1', { input: { message: 'Hi' } } as any, req);
    const [, , , input, options] = startRun.mock.calls[0] as any[];
    expect(input).toEqual({ message: 'Hi' });
    expect(options.attachments).toBeUndefined();
    expect(files.update).not.toHaveBeenCalled();
  });
});
