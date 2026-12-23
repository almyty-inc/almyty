import { MAX_RUN_CLIENT_NAME, mcpRunClient, sanitizeMcpClientName } from '../mcp-run-client';

describe('the MCP client a run names', () => {
  it('keeps an ordinary name', () => {
    expect(sanitizeMcpClientName('Claude Code')).toBe('Claude Code');
    expect(sanitizeMcpClientName('  OpenCode  ')).toBe('OpenCode');
  });

  it('drops control and bidi characters and collapses whitespace', () => {
    expect(sanitizeMcpClientName('Cur\u0000sor\n\t‮IDE')).toBe('Cur sor IDE');
  });

  it('bounds the length', () => {
    expect(sanitizeMcpClientName('a'.repeat(500))).toHaveLength(MAX_RUN_CLIENT_NAME);
  });

  it('has no name for nothing printable, a non-string or the SDK placeholder', () => {
    for (const raw of ['', '   ', '\u0000\u0001', 42, null, undefined, {}, 'unknown']) {
      expect(sanitizeMcpClientName(raw)).toBeNull();
    }
  });

  it('prefers the registered name, falls back to clientInfo, else none', () => {
    expect(mcpRunClient('Claude Code', { clientInfo: { name: 'claude-code' } })).toEqual({ name: 'Claude Code' });
    expect(mcpRunClient(null, { clientInfo: { name: 'cursor' } })).toEqual({ name: 'cursor' });
    expect(mcpRunClient('  ', { clientInfo: { name: 'unknown' } })).toBeNull();
    expect(mcpRunClient(undefined)).toBeNull();
  });
});
