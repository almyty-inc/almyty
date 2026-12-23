/**
 * Runs the ACP server starts (POST /agents/:id/runs) say where they came
 * from: `x-almyty-source: acp` and the editor's `clientInfo`, so the run
 * page reads "Started from: VS Code (ACP)" instead of nothing. The editor
 * workspace goes beside the message, by its folder's name only.
 */
import { AgentRunsController } from '../agent-runs.controller';
import { claimedRunSource, editorClientOf, startRunMetadata } from '../run-source';

const AGENT = '00000000-0000-4000-8000-000000000001';

function controller() {
  const runtimeService = { startRun: jest.fn(async () => ({ id: 'run-1', status: 'running' })) };
  return { ctl: new AgentRunsController(runtimeService as any), runtimeService };
}

const req = (headers: Record<string, string> = {}) => ({ headers, user: { sub: 'u-1', currentOrganizationId: 'org-1' } });
const READ = { name: 'editor_read_file', description: 'Read a file', parameters: { type: 'object', properties: {} } };

describe('run source: acp', () => {
  it('acp is a source a client may claim, beside chat_cli; made-up ones are not taken', () => {
    expect(claimedRunSource({ 'x-almyty-source': 'acp' })).toBe('acp');
    expect(claimedRunSource({ 'x-almyty-source': 'chat_cli' })).toBe('chat_cli');
    expect(claimedRunSource({ 'x-almyty-source': 'dashboard' })).toBeNull();
  });

  it('names known editors and keeps an unknown one by the name it gave', () => {
    expect(editorClientOf({ name: 'vscode-acp-client', version: '0.2.0' })).toEqual({ name: 'VS Code', id: 'vscode-acp-client', version: '0.2.0' });
    expect(editorClientOf({ name: 'zed', version: '0.201.0' })).toMatchObject({ name: 'Zed' });
    expect(editorClientOf({ name: 'intellij-idea' })).toMatchObject({ name: 'JetBrains' });
    expect(editorClientOf({ name: 'my-editor', title: 'My Editor' })).toEqual({ name: 'My Editor', id: 'my-editor' });
    expect(editorClientOf({ version: '1' })).toBeNull();
    expect(editorClientOf('vscode')).toBeNull();
  });

  it('the editor is taken only with the acp source', () => {
    expect(startRunMetadata({ 'x-almyty-source': 'acp' }, { client: { name: 'zed' } })).toEqual({ source: 'acp', client: { name: 'Zed', id: 'zed' } });
    expect(startRunMetadata({ 'x-almyty-source': 'chat_cli' }, { client: { name: 'zed' } })).toEqual({ source: 'chat_cli' });
    expect(startRunMetadata({}, { client: { name: 'zed' } })).toEqual({});
  });

  it('POST /agents/:id/runs stamps source, client and workspace on the run; the input is passed as typed', async () => {
    const { ctl, runtimeService } = controller();
    await ctl.startRun(
      AGENT,
      { input: 'Run the tests', clientTools: [READ], workspace: { name: '/Users/someone/code/shop' }, client: { name: 'vscode-acp-client', version: '0.2.0' } },
      req({ 'x-almyty-source': 'acp' }),
    );
    const [, , , input, options] = runtimeService.startRun.mock.calls[0] as any[];
    expect(input).toBe('Run the tests');
    expect(options.metadata).toEqual({
      source: 'acp',
      client: { name: 'VS Code', id: 'vscode-acp-client', version: '0.2.0' },
      workspace: { name: 'shop' },
    });
    expect(JSON.stringify(options)).not.toContain('/Users/someone');
  });

  it('a run without the header or client tools records neither', async () => {
    const { ctl, runtimeService } = controller();
    await ctl.startRun(AGENT, { input: 'hi', workspace: { name: 'shop' }, client: { name: 'zed' } }, req());
    const options = (runtimeService.startRun.mock.calls[0] as any[])[4];
    expect(options.metadata).toBeUndefined();
  });
});
