/**
 * The connector, end to end over real HTTP: one MCP URL (`/mcp`) a user adds
 * to a chat app, signs in to in the browser, picks an organization for, and
 * comes back connected. No token is pasted.
 *
 *   discovery (RFC 9728 / RFC 8414 at the root)
 *   -> 401 + WWW-Authenticate on `/mcp`
 *   -> registration (DCR) or a Client ID Metadata Document
 *   -> authorize (login redirect, consent redirect, consent info, approval)
 *   -> token -> tools/list and tools/call on `/mcp`
 *   -> refresh, revoke
 * plus the org binding, the audience binding, and that sessions and API
 * keys on `/mcp` work as before.
 *
 * Gated behind RUN_DB_INTEGRATION=1, like the gateway OAuth flow spec.
 */
import * as crypto from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import { DataSource } from 'typeorm';

import { listenOnLoopback, serveOnLoopback } from '../http';
import { cimdTestDocuments } from '../cimd-test-fetcher';
import { GlobalExceptionFilter } from '../../common/filters/global-exception.filter';
import { TestAppModule } from '../test-app.module';
import { Organization } from '../../entities/organization.entity';
import { User } from '../../entities/user.entity';
import { UserOrganization, OrganizationRole } from '../../entities/user-organization.entity';
import { Gateway } from '../../entities/gateway.entity';
import { OAuthClient } from '../../entities/oauth-client.entity';
import { AuthService } from '../../modules/auth/auth.service';
import { useIsolatedSchema, ensureSchema } from './isolated-schema.helper';

const SHOULD_RUN = process.env.RUN_DB_INTEGRATION === '1';
const describeIfDb = SHOULD_RUN ? describe : describe.skip;

const SCHEMA = 'mcp_connector_test';
if (SHOULD_RUN) useIsolatedSchema(SCHEMA);

describeIfDb('MCP connector: one URL, browser sign-in, org picked at consent (real HTTP)', () => {
  let app: INestApplication;
  let ds: DataSource;

  const SUFFIX = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const EMAIL = `connector-${SUFFIX}@test.com`;
  const OTHER_EMAIL = `connector-other-${SUFFIX}@test.com`;
  const PASSWORD = 'TestPass123!';
  const REGISTERED_ORG_NAME = `connector-ignore-${SUFFIX}`;
  const OTHER_ORG_NAME = `connector-other-ignore-${SUFFIX}`;
  const REDIRECT = 'http://127.0.0.1:33419/callback';

  let user: User;
  /** The organization registration made for the user. */
  let orgA: Organization;
  /** A second organization the user belongs to, with no system gateway yet. */
  let orgB: Organization;
  /** Someone else's organization. */
  let foreignOrg: Organization;
  let cookie: string;
  let base: string;
  let resource: string;

  const http$ = () => request(app.getHttpServer());

  async function login(email: string): Promise<string> {
    const res = await http$().post('/auth/login').send({ email, password: PASSWORD }).expect(200);
    const setCookie = res.headers['set-cookie'] as unknown as string[] | string;
    const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    return first.split(';')[0];
  }

  async function verifiedUser(email: string, organizationName: string): Promise<User> {
    await app.get(AuthService).register({
      email,
      password: PASSWORD,
      firstName: 'Connector',
      lastName: 'Test',
      organizationName,
    });
    const users = ds.getRepository(User);
    const u = await users.findOneByOrFail({ email });
    u.isVerified = true;
    u.verifiedAt = new Date();
    return users.save(u);
  }

  function pkce() {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
  }

  /** The browser half: authorize GET -> consent -> approval. Returns the code. */
  async function authorize(clientId: string, organizationId: string, challenge: string, state = 's1'): Promise<string> {
    const query = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'mcp:*',
      state,
      resource,
    };
    const consent = await http$().get('/oauth/authorize').set('Cookie', cookie).query(query).expect(302);
    expect(consent.headers.location).toMatch(/\/oauth\/consent\?/);
    expect(consent.headers.location).not.toContain('code=');

    const approved = await http$()
      .post('/oauth/authorize')
      .set('Cookie', cookie)
      .send({ ...query, organization_id: organizationId })
      .expect(201);
    expect(approved.body.state).toBe(state);
    expect(approved.body.iss).toBe(base);
    return approved.body.code;
  }

  function exchange(clientId: string, code: string, verifier: string) {
    return http$()
      .post('/oauth/token')
      .send({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource });
  }

  async function register(name = 'Claude'): Promise<string> {
    const res = await http$()
      .post('/oauth/register')
      .send({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' })
      .expect(201);
    return res.body.client_id;
  }

  function mcp(token: string, body: Record<string, unknown>) {
    return http$().post('/mcp').set('Authorization', `Bearer ${token}`).send({ jsonrpc: '2.0', id: 1, ...body });
  }

  beforeAll(async () => {
    useIsolatedSchema(SCHEMA);
    await ensureSchema(SCHEMA);
    const module: TestingModule = await Test.createTestingModule({ imports: [TestAppModule] }).compile();
    app = module.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await listenOnLoopback(app);
    ds = module.get(DataSource);

    user = await verifiedUser(EMAIL, REGISTERED_ORG_NAME);
    orgA = await ds.getRepository(Organization).findOneByOrFail({ name: REGISTERED_ORG_NAME });

    orgB = await ds.getRepository(Organization).save(
      ds.getRepository(Organization).create({ name: `Connector B ${SUFFIX}`, slug: `connector-b-${SUFFIX}` }),
    );
    await ds.getRepository(UserOrganization).save(
      ds.getRepository(UserOrganization).create({ userId: user.id, organizationId: orgB.id, role: OrganizationRole.ADMIN }),
    );

    await verifiedUser(OTHER_EMAIL, OTHER_ORG_NAME);
    foreignOrg = await ds.getRepository(Organization).findOneByOrFail({ name: OTHER_ORG_NAME });

    cookie = await login(EMAIL);

    const prm = await http$().get('/.well-known/oauth-protected-resource').expect(200);
    resource = prm.body.resource;
    base = prm.body.authorization_servers[0];
  }, 60000);

  afterAll(async () => {
    if (ds?.isInitialized) {
      try {
        const orgIds = [orgA?.id, orgB?.id, foreignOrg?.id].filter(Boolean);
        for (const id of orgIds) {
          await ds.query('DELETE FROM oauth_access_tokens WHERE "organizationId" = $1', [id]);
          await ds.query('DELETE FROM oauth_authorization_codes WHERE "organizationId" = $1', [id]);
          await ds.getRepository(Gateway).delete({ organizationId: id });
        }
        await ds.getRepository(UserOrganization).delete({ userId: user?.id });
        await ds.getRepository(User).delete({ email: EMAIL });
        await ds.getRepository(User).delete({ email: OTHER_EMAIL });
        for (const id of orgIds) await ds.getRepository(Organization).delete({ id });
      } catch {
        // best effort; the schema is the spec's own
      }
    }
    if (app) await app.close();
  }, 30000);

  describe('discovery', () => {
    it('serves the protected resource metadata for /mcp at the root and path-inserted locations', async () => {
      for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
        const res = await http$().get(path).expect(200);
        expect(res.body.resource).toBe(`${base}/mcp`);
        expect(res.body.authorization_servers).toEqual([base]);
        expect(res.body.scopes_supported).toEqual(expect.arrayContaining(['mcp:*', 'mcp:tools']));
        expect(res.body.bearer_methods_supported).toEqual(['header']);
      }
    });

    it('serves org-agnostic authorization server metadata at the RFC 8414 root', async () => {
      const res = await http$().get('/.well-known/oauth-authorization-server').expect(200);
      expect(res.body).toMatchObject({
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        revocation_endpoint: `${base}/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
    });
  });

  describe('/mcp without a credential', () => {
    it('answers 401 with the resource metadata challenge, POST and GET', async () => {
      const post = await http$().post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }).expect(401);
      expect(post.headers['www-authenticate']).toBe(
        `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
      );
      const get = await http$().get('/mcp').expect(401);
      expect(get.headers['www-authenticate']).toContain('resource_metadata=');
    });

    it('adds error="invalid_token" when a bad token is presented', async () => {
      for (const bad of ['almyty_at_not-a-real-token', 'not-a-jwt']) {
        const res = await mcp(bad, { method: 'tools/list' }).expect(401);
        expect(res.headers['www-authenticate']).toBe(
          `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`,
        );
      }
    });
  });

  describe('a registered (DCR) client, start to finish', () => {
    it('sends a signed-out user to the login page with the way back, sign-up included', async () => {
      const clientId = await register();
      const { challenge } = pkce();
      const res = await http$()
        .get('/oauth/authorize')
        .query({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'x' })
        .expect(302);
      const location = new URL(res.headers.location);
      expect(location.pathname).toBe('/auth/login');
      const returnTo = new URL(location.searchParams.get('returnTo')!);
      expect(`${returnTo.origin}${returnTo.pathname}`).toBe(`${base}/oauth/authorize`);
      expect(returnTo.searchParams.get('client_id')).toBe(clientId);
    });

    it('lists every organization of the user on the consent info, the freshly registered one included', async () => {
      const clientId = await register();
      const res = await http$()
        .get('/oauth/consent-info')
        .set('Cookie', cookie)
        .query({ client_id: clientId, redirect_uri: REDIRECT, scope: 'mcp:*' })
        .expect(200);
      expect(res.body.clientName).toBe('Claude');
      expect(res.body.issuer).toBe(base);
      const ids = res.body.organizations.map((o: any) => o.id).sort();
      expect(ids).toEqual([orgA.id, orgB.id].sort());
      expect(ids).not.toContain(foreignOrg.id);
    });

    it('ends in a working tools/list and tools/call on /mcp for the chosen organization', async () => {
      const clientId = await register();
      const { verifier, challenge } = pkce();
      const code = await authorize(clientId, orgA.id, challenge);
      const token = await exchange(clientId, code, verifier).expect(200);
      expect(token.body.token_type).toBe('bearer');
      expect(token.body.access_token).toMatch(/^almyty_at_/);

      const init = await mcp(token.body.access_token, {
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }).expect(200);
      expect(init.body.result.serverInfo.name).toBe('almyty');

      const list = await mcp(token.body.access_token, { method: 'tools/list', params: {} }).expect(200);
      const names = list.body.result.tools.map((t: any) => t.name);
      expect(names).toEqual(expect.arrayContaining(['list_apis', 'list_gateways', 'list_agents']));

      const call = await mcp(token.body.access_token, {
        method: 'tools/call',
        params: { name: 'list_apis', arguments: {} },
      }).expect(200);
      expect(call.body.result.isError).toBeUndefined();
    });

    it('refreshes and revokes at the connector endpoints', async () => {
      const clientId = await register();
      const { verifier, challenge } = pkce();
      const code = await authorize(clientId, orgA.id, challenge);
      const first = (await exchange(clientId, code, verifier).expect(200)).body;

      const refreshed = await http$()
        .post('/oauth/token')
        .send({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: clientId })
        .expect(200);
      await mcp(refreshed.body.access_token, { method: 'tools/list' }).expect(200);

      await http$()
        .post('/oauth/revoke')
        .send({ token: refreshed.body.access_token, token_type_hint: 'access_token', client_id: clientId })
        .expect(200);
      const after = await mcp(refreshed.body.access_token, { method: 'tools/list' }).expect(401);
      expect(after.headers['www-authenticate']).toContain('error="invalid_token"');
    });

    it('refuses a code replayed or exchanged at a gateway token endpoint', async () => {
      const clientId = await register();
      const { verifier, challenge } = pkce();
      const code = await authorize(clientId, orgA.id, challenge);
      // A connector client is not a client of any gateway.
      await http$()
        .post(`/${orgA.slug}/almyty/token`)
        .send({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })
        .expect(401);
      await exchange(clientId, code, verifier).expect(200);
      await exchange(clientId, code, verifier).expect(401);
    });
  });

  describe('the organization binding', () => {
    it('makes the system gateway of an organization that had none, and serves that organization only', async () => {
      const clientId = await register();
      const tokens: Record<string, string> = {};
      for (const org of [orgA, orgB]) {
        const { verifier, challenge } = pkce();
        const code = await authorize(clientId, org.id, challenge);
        tokens[org.id] = (await exchange(clientId, code, verifier).expect(200)).body.access_token;
      }

      for (const org of [orgA, orgB]) {
        const system = await ds.getRepository(Gateway).findOneByOrFail({ organizationId: org.id, isSystem: true });
        const res = await mcp(tokens[org.id], {
          method: 'tools/call',
          params: { name: 'list_gateways', arguments: {} },
        }).expect(200);
        const payload = JSON.parse(res.body.result.content[0].text);
        const ids = payload.gateways.map((g: any) => g.id);
        expect(ids).toContain(system.id);
        const other = await ds
          .getRepository(Gateway)
          .findOneByOrFail({ organizationId: org.id === orgA.id ? orgB.id : orgA.id, isSystem: true });
        expect(ids).not.toContain(other.id);
      }

      // Org A's token does not reach org B's own MCP server either.
      await http$()
        .post(`/${orgB.slug}/almyty`)
        .set('Authorization', `Bearer ${tokens[orgA.id]}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        .expect(401);
    });

    it('refuses approval for an organization the user does not belong to', async () => {
      const clientId = await register();
      const { challenge } = pkce();
      const res = await http$()
        .post('/oauth/authorize')
        .set('Cookie', cookie)
        .send({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          organization_id: foreignOrg.id,
        })
        .expect(403);
      expect(res.body.error ?? res.body.message).toBeDefined();
    });

    it('does not accept a gateway token on /mcp: the audience is the gateway', async () => {
      // An OAuth token from the per-gateway flow on /{org}/almyty.
      const gwClient = await http$()
        .post(`/${orgA.slug}/almyty/register`)
        .send({ client_name: 'gateway-client', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' })
        .expect(201);
      const { verifier, challenge } = pkce();
      const approved = await http$()
        .post(`/${orgA.slug}/almyty/authorize`)
        .set('Cookie', cookie)
        .send({
          response_type: 'code',
          client_id: gwClient.body.client_id,
          redirect_uri: REDIRECT,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        })
        .expect(201);
      const token = await http$()
        .post(`/${orgA.slug}/almyty/token`)
        .send({
          grant_type: 'authorization_code',
          code: approved.body.code,
          redirect_uri: REDIRECT,
          client_id: gwClient.body.client_id,
          code_verifier: verifier,
        })
        .expect(200);

      // Still good where it was issued for...
      await http$()
        .post(`/${orgA.slug}/almyty`)
        .set('Authorization', `Bearer ${token.body.access_token}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        .expect(200);
      // ...and refused on /mcp.
      await mcp(token.body.access_token, { method: 'tools/list' }).expect(401);
    });
  });

  describe('a Client ID Metadata Document client', () => {
    const CLIENT_ID = `https://client.example.test/connector/${SUFFIX}/client.json`;
    let docServer: http.Server;

    beforeAll(async () => {
      docServer = await serveOnLoopback((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=600' });
        res.end(
          JSON.stringify({
            client_id: CLIENT_ID,
            client_name: 'Metadata Client',
            redirect_uris: [REDIRECT],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
            application_type: 'native',
          }),
        );
      });
      const port = (docServer.address() as AddressInfo).port;
      cimdTestDocuments.serve = async (url) => {
        const res = await fetch(`http://127.0.0.1:${port}${new URL(url).pathname}`);
        return { status: res.status, cacheControl: res.headers.get('cache-control'), body: await res.text() };
      };
    });

    afterAll(async () => {
      cimdTestDocuments.serve = null;
      await new Promise<void>((resolve) => docServer.close(() => resolve()));
      await ds.getRepository(OAuthClient).delete({ clientId: CLIENT_ID });
    });

    it('signs in without registering and ends in a working tools/list on /mcp', async () => {
      const { verifier, challenge } = pkce();
      const consent = await http$()
        .get('/oauth/consent-info')
        .set('Cookie', cookie)
        .query({ client_id: CLIENT_ID, redirect_uri: REDIRECT, scope: 'mcp:*' })
        .expect(200);
      expect(consent.body.clientHost).toBe('client.example.test');

      const code = await authorize(CLIENT_ID, orgB.id, challenge, 'cimd');
      const token = await exchange(CLIENT_ID, code, verifier).expect(200);
      const list = await mcp(token.body.access_token, { method: 'tools/list' }).expect(200);
      expect(list.body.result.tools.length).toBeGreaterThan(0);
    });
  });

  describe('sessions and API keys on /mcp, as before', () => {
    it('serves a signed-in session the organization tools', async () => {
      const res = await http$()
        .post('/mcp')
        .set('Cookie', cookie)
        .set('X-Organization-Id', orgA.id)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        .expect(200);
      // The org's own tools (McpService, stubbed in TestAppModule), not the management set.
      expect(res.body.result.tools.map((t: any) => t.name)).toEqual(['org_tool']);
    });

    it('serves an API key the organization tools', async () => {
      const created = await http$()
        .post('/auth/api-keys')
        .set('Cookie', cookie)
        .set('X-Organization-Id', orgA.id)
        .send({ name: 'stdio proxy' })
        .expect(201);
      const apiKey = created.body.data.apiKey as string;
      const res = await http$()
        .post('/mcp')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('X-Organization-Id', orgA.id)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        .expect(200);
      expect(res.body.result.tools.map((t: any) => t.name)).toEqual(['org_tool']);
    });
  });
});
