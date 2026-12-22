import { CimdFetchResult, McpOAuthCimdService } from '../services/mcp-oauth-cimd.service';
import { McpOAuthService } from '../services/mcp-oauth.service';
import { redirectUriMatches } from '../services/mcp-oauth-helpers.helper';
import { fakeRepository } from '../../../test/fake-repository';
import { snapshotEnv } from '../../../test/env';

/**
 * RFC 8252 section 7.3: a native app listens on whatever loopback port is
 * free, so the port of a loopback redirect is not part of the match.
 * Claude Code's client metadata document registers
 * `http://localhost/callback` and sends `http://localhost:<port>/callback`;
 * an exact match answered "redirect_uri does not match any registered URI".
 */
describe('loopback redirect_uri port (RFC 8252 7.3)', () => {
  describe('redirectUriMatches', () => {
    it.each([
      [['http://localhost/callback'], 'http://localhost:53124/callback'],
      [['http://localhost:3000/callback'], 'http://localhost:4567/callback'],
      [['http://127.0.0.1/cb'], 'http://127.0.0.1:8080/cb'],
      [['http://[::1]:1/cb'], 'http://[::1]:9999/cb'],
      [['https://client.example.com/cb'], 'https://client.example.com/cb'],
      [['cursor://anysphere/cb'], 'cursor://anysphere/cb'],
    ])('accepts %j for %s', (registered, presented) => {
      expect(redirectUriMatches(registered, presented)).toBe(true);
    });

    it.each([
      // Path, host and scheme still match exactly.
      [['http://localhost/callback'], 'http://localhost:5000/other'],
      [['http://localhost/callback'], 'http://127.0.0.1:5000/callback'],
      [['http://127.0.0.1/cb'], 'http://[::1]:5000/cb'],
      [['http://localhost/callback'], 'https://localhost:5000/callback'],
      [['http://localhost/callback'], 'http://localhost:5000/callback?x=1'],
      [['http://localhost/callback'], 'http://user:pw@localhost:5000/callback'],
      // Anything that is not loopback http keeps the exact match.
      [['https://client.example.com/cb'], 'https://client.example.com:8443/cb'],
      [['https://localhost/cb'], 'https://localhost:8443/cb'],
      [['http://evil.example.com/cb'], 'http://evil.example.com:81/cb'],
      [['cursor://anysphere/cb'], 'cursor://anysphere:1/cb'],
      [['http://localhost/callback'], 'not a url'],
    ])('refuses %j for %s', (registered, presented) => {
      expect(redirectUriMatches(registered, presented)).toBe(false);
    });
  });

  const code = { codeChallenge: 'x'.repeat(43), codeChallengeMethod: 'S256' };

  it('a registered client with a loopback redirect authorizes on any port, and nothing else loosens', async () => {
    const clients = fakeRepository<any>({ idPrefix: 'client' });
    const codes = fakeRepository<any>({ idPrefix: 'code' });
    clients.seed({
      clientId: 'mcp_client_loop',
      clientName: 'CLI',
      gatewayId: 'gw-1',
      isActive: true,
      isMetadataDocument: false,
      redirectUris: ['http://127.0.0.1/callback', 'https://app.example.com/cb'],
      scope: 'tools:read',
    });
    const oauth = new McpOAuthService(clients as any, codes as any, {} as any);

    await expect(oauth.getConsentInfo('mcp_client_loop', 'gw-1', 'http://127.0.0.1:61000/callback')).resolves.toMatchObject({ clientName: 'CLI' });
    await oauth.createAuthorizationCode('mcp_client_loop', 'u-1', 'gw-1', 'org-1', { redirectUri: 'http://127.0.0.1:61000/callback', ...code });
    // The code remembers the exact URI presented, which the token request must repeat.
    expect(codes.rows()[0].redirectUri).toBe('http://127.0.0.1:61000/callback');

    await expect(
      oauth.createAuthorizationCode('mcp_client_loop', 'u-1', 'gw-1', 'org-1', { redirectUri: 'https://app.example.com:8443/cb', ...code }),
    ).rejects.toThrow(/does not match any registered URI/);
    await expect(oauth.getConsentInfo('mcp_client_loop', 'gw-1', 'http://127.0.0.1:61000/elsewhere')).rejects.toThrow(/does not match/);
  });

  describe('a client metadata document client', () => {
    const restore = snapshotEnv('MCP_CIMD_ENABLED', 'MCP_CIMD_FETCHES_PER_HOST', 'MCP_OAUTH_INFER_APPLICATION_TYPE', 'NODE_ENV');
    afterEach(restore);

    const URL_ID = 'https://claude.ai/oauth/claude-code-client-metadata';
    const doc = JSON.stringify({
      client_id: URL_ID,
      client_name: 'Claude Code',
      redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
    });

    function build() {
      const clients = fakeRepository<any>({ idPrefix: 'client' });
      const codes = fakeRepository<any>({ idPrefix: 'code' });
      const store = new Map<string, string>();
      const redis = {
        get: jest.fn(async (k: string) => store.get(k) ?? null),
        setex: jest.fn(async (k: string, _t: number, v: string) => { store.set(k, v); return 'OK'; }),
        incr: jest.fn(async () => 1),
        expire: jest.fn(async () => 1),
      };
      const fetcher = jest.fn(async (): Promise<CimdFetchResult> => ({ status: 200, cacheControl: 'max-age=600', body: doc }));
      const cimd = new McpOAuthCimdService(clients as any, redis as any, fetcher as any);
      return { oauth: new McpOAuthService(clients as any, codes as any, {} as any, cimd), codes };
    }

    it('accepts the random callback port Claude Code listens on', async () => {
      const { oauth, codes } = build();
      const consent = await oauth.getConsentInfo(URL_ID, 'gw-1', 'http://localhost:54321/callback');
      expect(consent).toMatchObject({ clientName: 'Claude Code', clientHost: 'claude.ai' });
      await oauth.createAuthorizationCode(URL_ID, 'u-1', 'gw-1', 'org-1', { redirectUri: 'http://localhost:54321/callback', ...code });
      expect(codes.rows()[0]).toMatchObject({ clientId: URL_ID, redirectUri: 'http://localhost:54321/callback' });
    });

    it('still refuses another path, host or scheme', async () => {
      const { oauth } = build();
      for (const uri of ['http://localhost:54321/other', 'http://evil.example.com:54321/callback', 'https://localhost:54321/callback']) {
        await expect(oauth.createAuthorizationCode(URL_ID, 'u-1', 'gw-1', 'org-1', { redirectUri: uri, ...code })).rejects.toThrow(/redirect_uri/);
      }
    });
  });
});
