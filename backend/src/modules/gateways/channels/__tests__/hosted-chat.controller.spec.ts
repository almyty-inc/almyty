import { BadRequestException, HttpException, NotFoundException } from '@nestjs/common';

import { HostedChatController } from '../hosted-chat.controller';
import { HostedChatService } from '../hosted-chat.service';
import { Gateway, GatewayStatus, GatewayType } from '../../../../entities/gateway.entity';
import type { EndUser } from '../../../../entities/end-user.entity';
import { ChannelAttachmentReader } from '../channel-attachments.service';
import { TextExtractorService } from '../../../files/text-extractor.service';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * The HTTP layer of the public chat API.
 *
 * Every route here is unauthenticated and reachable by anyone on the
 * internet, so these tests are less about happy paths than about what
 * the routes refuse: an id the caller supplied, a run they do not own,
 * a host that is not theirs.
 */
describe('HostedChatController', () => {
  let hostedChat: any;
  let gatewayRateLimit: any;
  let agentRuntimeService: any;
  let controller: HostedChatController;
  let res: any;

  const gateway = (): Gateway => {
    const gw = new Gateway();
    gw.id = 'gw-1';
    gw.name = 'Acme chat';
    gw.type = GatewayType.HOSTED_CHAT;
    gw.status = GatewayStatus.ACTIVE;
    gw.organizationId = 'org-1';
    gw.agentId = 'agent-1';
    gw.configuration = {
      bot_token: 'xoxb-secret',
      hostedChat: { slug: 'acme', appName: 'Acme Assistant' },
    };
    return gw;
  };

  const endUser = { id: 'eu-1' } as EndUser;

  const req = (overrides: any = {}) =>
    ({
      headers: {},
      cookies: {},
      ip: '203.0.113.9',
      on: jest.fn(),
      ...overrides,
    }) as any;

  beforeEach(() => {
    res = {
      cookie: jest.fn(),
      setHeader: jest.fn(),
      json: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
      flushHeaders: jest.fn(),
    };
    hostedChat = {
      findBySlug: jest.fn(async () => gateway()),
      findByCustomDomain: jest.fn(async () => null),
      publicBranding: jest.fn(() => ({ appName: 'Acme Assistant' })),
      resolveEndUser: jest.fn(async () => ({ endUser, issuedSessionKey: null })),
      listConversations: jest.fn(async () => []),
      findConversation: jest.fn(async () => ({ id: 'conv-1', title: 'New chat' })),
      startConversation: jest.fn(async () => ({ id: 'conv-1', title: 'hello' })),
      listMessages: jest.fn(async () => []),
      runBelongsToEndUser: jest.fn(async () => true),
      authMode: jest.fn(() => 'public_link'),
      requiresAuth: jest.fn(() => false),
      isAuthorized: jest.fn(() => true),
      authModeAvailable: jest.fn(async () => true),
      deleteConversation: jest.fn(async () => undefined),
      deleteVisitor: jest.fn(async () => undefined),
      exportVisitor: jest.fn(async () => ({ exportedAt: 'now', conversations: [] })),
      // The reply stream only ever finds a visitor; it never makes one.
      findEndUser: jest.fn(async () => endUser),
      openRunOf: jest.fn(async () => null),
      // What the chat shows besides the conversation (web-chat-extras.ts).
      settingsForRun: jest.fn(async () => []),
      visitorSettings: jest.fn(async () => ({ fields: [], values: {} })),
      saveVisitorSettings: jest.fn(async () => ({ fields: [], values: {} })),
      recordedRun: jest.fn(async () => null),
      setupOf: jest.fn(async () => ({})),
    };
    gatewayRateLimit = {
      check: jest.fn(async () => ({ limited: false })),
      checkVisitor: jest.fn(async () => ({ limited: false })),
      checkVisitorStream: jest.fn(async () => ({ limited: false })),
    };
    agentRuntimeService = {
      startRun: jest.fn(async () => ({ id: 'run-1' })),
      getRun: jest.fn(async () => ({
        id: 'run-1',
        status: 'running',
        agent: { agentConfig: {} },
      })),
      subscribeRunEvents: jest.fn(async (_runId, handler) => {
        handler({ type: 'run.completed', data: { output: 'done' } });
      }),
    };
    controller = new HostedChatController(hostedChat, gatewayRateLimit, agentRuntimeService);
  });

  describe('per-visitor rate limit', () => {
    it('checks the visitor share with the visitor id and hashed address, after the surface ceiling', async () => {
      await controller.postMessage('acme', { message: 'hi' }, req({ headers: { 'x-forwarded-for': '198.51.100.7' } }), res);
      expect(gatewayRateLimit.checkVisitor).toHaveBeenCalledWith(expect.objectContaining({ id: 'gw-1' }), {
        endUserId: 'eu-1',
        clientHash: expect.stringMatching(/^[0-9a-f]{32}$/),
      });
    });

    it('answers 429 with a visitor-specific code and Retry-After, and starts no run', async () => {
      gatewayRateLimit.checkVisitor.mockResolvedValue({ limited: true, code: 'VISITOR_RATE_LIMITED', message: 'Too many messages from you (60 per hour). Please wait 40 seconds.', retryAfterSeconds: 40 });
      const failure = await controller.postMessage('acme', { message: 'hi' }, req(), res).catch((e) => e);
      expect(failure).toBeInstanceOf(HttpException);
      expect(failure.getStatus()).toBe(429);
      expect(failure.getResponse()).toMatchObject({ code: 'VISITOR_RATE_LIMITED' });
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '40');
      expect(agentRuntimeService.startRun).not.toHaveBeenCalled();
    });

    it('keeps the surface ceiling distinguishable from the visitor share', async () => {
      gatewayRateLimit.check.mockResolvedValue({ limited: true, code: 'SURFACE_RATE_LIMITED', message: 'Gateway rate limit exceeded', retryAfterSeconds: 5 });
      const failure = await controller.postMessage('acme', { message: 'hi' }, req(), res).catch((e) => e);
      expect(failure.getResponse()).toMatchObject({ code: 'SURFACE_RATE_LIMITED' });
      expect(gatewayRateLimit.checkVisitor).not.toHaveBeenCalled();
    });
  });

  describe('visitor self-service', () => {
    it('deletes one conversation, scoped to the cookie visitor', async () => {
      const out = await controller.deleteConversation('acme', 'conv-1', req(), res);
      expect(hostedChat.deleteConversation).toHaveBeenCalledWith(endUser, 'conv-1');
      expect(out).toEqual({ success: true });
    });

    it('erases the visitor and clears the cookie', async () => {
      res.clearCookie = jest.fn();
      await controller.deleteMe('acme', req(), res);
      expect(hostedChat.deleteVisitor).toHaveBeenCalledWith(expect.objectContaining({ id: 'gw-1' }), endUser);
      expect(res.clearCookie).toHaveBeenCalledWith(HostedChatService.SESSION_COOKIE, { path: '/' });
    });

    it('exports as a download, and counts it against the visitor share', async () => {
      const out = await controller.exportMe('acme', req(), res);
      expect(gatewayRateLimit.checkVisitor).toHaveBeenCalled();
      expect(res.setHeader).toHaveBeenCalledWith('Content-Disposition', 'attachment; filename="acme-my-data.json"');
      expect(out).toMatchObject({ conversations: [] });
    });

    it('refuses with a stable code when the product switched the right off', async () => {
      const gw = gateway();
      (gw.configuration as any).hostedChat.visitorCanDelete = false;
      (gw.configuration as any).hostedChat.visitorCanExport = false;
      hostedChat.findBySlug.mockResolvedValue(gw);
      for (const call of [
        () => controller.deleteConversation('acme', 'conv-1', req(), res),
        () => controller.deleteMe('acme', req(), res),
        () => controller.exportMe('acme', req(), res),
      ]) {
        const failure = await call().catch((e) => e);
        expect(failure.getStatus()).toBe(403);
        expect(failure.getResponse()).toMatchObject({ code: 'VISITOR_RIGHT_DISABLED' });
      }
      expect(hostedChat.deleteConversation).not.toHaveBeenCalled();
      expect(hostedChat.deleteVisitor).not.toHaveBeenCalled();
    });

    it('applies the auth gate before any self-service action', async () => {
      hostedChat.authMode.mockReturnValue('sso');
      hostedChat.requiresAuth.mockReturnValue(true);
      hostedChat.isAuthorized.mockReturnValue(false);
      await expect(controller.deleteMe('acme', req(), res)).rejects.toMatchObject({ status: 401 });
      expect(hostedChat.deleteVisitor).not.toHaveBeenCalled();
    });

    it('tells the runtime whether visitor turns may feed shared memory, and to compose the answer', async () => {
      await controller.postMessage('acme', { message: 'hi' }, req(), res);
      const options = agentRuntimeService.startRun.mock.calls[0][4];
      // composeFinalAnswer: the visitor watches the reply stream, so the
      // answer is written by a no-tools call (agents/final-answer.ts).
      expect(options.metadata).toEqual({ source: 'web_chat', visitorMemory: false, composeFinalAnswer: true });
    });
  });

  describe('visitor auth gate', () => {
    const requireSso = () => {
      hostedChat.authMode.mockReturnValue('sso');
      hostedChat.requiresAuth.mockReturnValue(true);
    };

    it('admits anyone on a public-link surface without asking who they are', async () => {
      await controller.listConversations('acme', req(), res);
      expect(hostedChat.isAuthorized).not.toHaveBeenCalled();
    });

    it('refuses an anonymous visitor on an SSO surface with a stable code', async () => {
      requireSso();
      hostedChat.isAuthorized.mockReturnValue(false);
      const failure = await controller.listConversations('acme', req(), res).catch((e) => e);
      expect(failure).toBeInstanceOf(HttpException);
      expect(failure.getStatus()).toBe(401);
      expect(failure.getResponse()).toMatchObject({ code: 'AUTH_REQUIRED', authMode: 'sso' });
    });

    it('gates sending, streaming and transcripts the same way', async () => {
      requireSso();
      hostedChat.isAuthorized.mockReturnValue(false);
      await expect(controller.postMessage('acme', { message: 'hi' }, req(), res)).rejects.toMatchObject({ status: 401 });
      await expect(controller.messages('acme', 'conv-1', req(), res)).rejects.toMatchObject({ status: 401 });
      expect(agentRuntimeService.startRun).not.toHaveBeenCalled();
    });

    it('admits a visitor signed in the required way', async () => {
      requireSso();
      hostedChat.isAuthorized.mockReturnValue(true);
      const out = await controller.listConversations('acme', req(), res);
      expect(out.success).toBe(true);
    });

    it('closes an SSO surface whose organization is not entitled, instead of opening it', async () => {
      requireSso();
      hostedChat.authModeAvailable.mockResolvedValue(false);
      hostedChat.isAuthorized.mockReturnValue(true);
      const failure = await controller.listConversations('acme', req(), res).catch((e) => e);
      expect(failure.getStatus()).toBe(503);
      expect(failure.getResponse()).toMatchObject({ code: 'AUTH_MODE_UNAVAILABLE' });
    });

    it('reports who the visitor is without gating, so the page can show a sign-in', async () => {
      requireSso();
      hostedChat.isAuthorized.mockReturnValue(false);
      const out = await controller.me('acme', req(), res);
      expect(out.data).toMatchObject({ authMode: 'sso', authenticated: false, available: true });
    });
  });

  describe('session cookie', () => {
    it('sets an httpOnly cookie with no Domain, so it is scoped per tenant host', async () => {
      hostedChat.resolveEndUser.mockResolvedValueOnce({ endUser, issuedSessionKey: 'fresh' });
      await controller.listConversations('acme', req(), res);

      const [name, value, options] = res.cookie.mock.calls[0];
      expect(name).toBe(HostedChatService.SESSION_COOKIE);
      expect(value).toBe('fresh');
      expect(options.httpOnly).toBe(true);
      // An explicit Domain would let one tenant's app read another's session.
      expect(options.domain).toBeUndefined();
    });

    it('does not reissue a cookie for a visitor who already has one', async () => {
      await controller.listConversations('acme', req({ cookies: { almyty_chat_session: 'known' } }), res);
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('passes the caller cookie through to resolution', async () => {
      await controller.listConversations('acme', req({ cookies: { almyty_chat_session: 'abc' } }), res);
      expect(hostedChat.resolveEndUser).toHaveBeenCalledWith(expect.anything(), 'abc', '203.0.113.9');
    });

    it('takes the hop our own proxy appended, not the one the caller wrote', async () => {
      // Behind the ingress, req.ip is the proxy, so per-IP limits would
      // otherwise bucket every visitor together — hence reading
      // X-Forwarded-For at all. But the header grows left to right and
      // only the RIGHTMOST entry was appended by something we control;
      // this used to take the leftmost, which is whatever the caller
      // sent. That made the per-IP bucket on this unauthenticated
      // LLM-invoking route a key the caller chose.
      await controller.listConversations(
        'acme',
        req({ headers: { 'x-forwarded-for': '198.51.100.4, 10.0.0.1' } }),
        res,
      );
      expect(hostedChat.resolveEndUser).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
        '10.0.0.1',
      );
    });

    it('gives a caller rotating the forged hop the same address every time', async () => {
      for (const forged of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) {
        await controller.listConversations(
          'acme',
          req({ headers: { 'x-forwarded-for': `${forged}, 10.0.0.1` } }),
          res,
        );
      }
      const addresses = hostedChat.resolveEndUser.mock.calls.map((c: any[]) => c[2]);
      expect(new Set(addresses)).toEqual(new Set(['10.0.0.1']));
    });
  });

  describe('branding', () => {
    it('returns presentation fields only', async () => {
      const result = await controller.branding('acme', res);
      expect(result.data).toEqual({ appName: 'Acme Assistant' });
      expect(JSON.stringify(result)).not.toContain('xoxb-secret');
    });

    it('propagates a 404 for an unknown slug', async () => {
      hostedChat.findBySlug.mockRejectedValueOnce(new NotFoundException('Chat app not found'));
      await expect(controller.branding('nope', res)).rejects.toThrow(NotFoundException);
    });
  });

  describe('by-host resolution', () => {
    it('resolves a tenant subdomain by slug', async () => {
      await controller.byHost(req({ headers: { host: 'acme.almyty.app' } }), res);
      expect(hostedChat.findBySlug).toHaveBeenCalledWith('acme');
      expect(hostedChat.findByCustomDomain).not.toHaveBeenCalled();
    });

    it('falls through to a custom domain for a host outside the base domain', async () => {
      hostedChat.findByCustomDomain.mockResolvedValueOnce(gateway());
      await controller.byHost(req({ headers: { host: 'chat.acme.com' } }), res);
      expect(hostedChat.findByCustomDomain).toHaveBeenCalledWith('chat.acme.com');
    });

    it('404s for a host belonging to nobody', async () => {
      await expect(
        controller.byHost(req({ headers: { host: 'evil.example' } }), res),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('varies on Host so a shared cache cannot mix tenants', async () => {
      await controller.byHost(req({ headers: { host: 'acme.almyty.app' } }), res);
      expect(res.setHeader).toHaveBeenCalledWith('Vary', 'Host, X-Forwarded-Host');
    });

    it('prefers the forwarded host, which is what the ingress sets', async () => {
      await controller.byHost(
        req({ headers: { host: 'internal-svc', 'x-forwarded-host': 'acme.almyty.app' } }),
        res,
      );
      expect(hostedChat.findBySlug).toHaveBeenCalledWith('acme');
    });
  });

  describe('sending a message', () => {
    it('starts a run attributed to the visitor, not a dashboard user', async () => {
      // The visitor id goes in endUserId, never in the userId slot.
      // `conversations.userId` references `users`, and a visitor has no
      // row there, so passing it as userId made every conversation
      // write fail — a hosted chat accepted the message and then died
      // at the first model call.
      const result = await controller.postMessage('acme', { message: 'hello' }, req(), res);
      expect(agentRuntimeService.startRun).toHaveBeenCalledWith(
        'agent-1',
        'org-1',
        null,
        'hello',
        expect.objectContaining({ conversationId: 'conv-1', endUserId: 'eu-1' }),
      );
      expect(result.data).toEqual({ runId: 'run-1', conversationId: 'conv-1' });
    });

    it('rejects an empty or whitespace message', async () => {
      for (const message of ['', '   ', undefined]) {
        await expect(
          controller.postMessage('acme', { message } as any, req(), res),
        ).rejects.toThrow(BadRequestException);
      }
    });

    it('rejects a message past the length cap', async () => {
      await expect(
        controller.postMessage('acme', { message: 'x'.repeat(4001) }, req(), res),
      ).rejects.toThrow(BadRequestException);
    });

    it('returns 429 with Retry-After when the surface is rate limited', async () => {
      gatewayRateLimit.check.mockResolvedValueOnce({ limited: true, retryAfterSeconds: 30 });
      await expect(
        controller.postMessage('acme', { message: 'hello' }, req(), res),
      ).rejects.toMatchObject({ status: 429 });
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '30');
    });

    it('checks the rate limit before starting any run', async () => {
      gatewayRateLimit.check.mockResolvedValueOnce({ limited: true });
      await expect(
        controller.postMessage('acme', { message: 'hello' }, req(), res),
      ).rejects.toBeInstanceOf(HttpException);
      expect(agentRuntimeService.startRun).not.toHaveBeenCalled();
    });

    it('continues an existing conversation only through the ownership-scoped lookup', async () => {
      await controller.postMessage('acme', { message: 'hi', conversationId: 'conv-9' }, req(), res);
      // Never a bare findOne on the supplied id.
      expect(hostedChat.findConversation).toHaveBeenCalledWith(endUser, 'conv-9');
      expect(hostedChat.startConversation).not.toHaveBeenCalled();
    });

    it('refuses to continue another visitor conversation', async () => {
      hostedChat.findConversation.mockRejectedValueOnce(new NotFoundException());
      await expect(
        controller.postMessage('acme', { message: 'hi', conversationId: 'someone-elses' }, req(), res),
      ).rejects.toThrow(NotFoundException);
      expect(agentRuntimeService.startRun).not.toHaveBeenCalled();
    });
  });

  describe('streaming', () => {
    it('requires a runId', async () => {
      await expect(controller.stream('acme', '', req(), res)).rejects.toThrow(BadRequestException);
    });

    it('never makes a visitor: no cookie is a stranger, 404, and no row is written', async () => {
      hostedChat.findEndUser.mockResolvedValueOnce(null);
      await expect(controller.stream('acme', 'run-1', req(), res)).rejects.toMatchObject({ status: 404 });
      expect(hostedChat.findEndUser).toHaveBeenCalledWith(expect.objectContaining({ id: 'gw-1' }), undefined);
      expect(hostedChat.resolveEndUser).not.toHaveBeenCalled();
      expect(hostedChat.runBelongsToEndUser).not.toHaveBeenCalled();
      expect(res.setHeader).not.toHaveBeenCalledWith('Content-Type', 'text/event-stream');
      expect(res.cookie).not.toHaveBeenCalled();
    });

    it('a cookie nobody holds is refused the same way', async () => {
      hostedChat.findEndUser.mockResolvedValueOnce(null);
      await expect(
        controller.stream('acme', 'run-1', req({ cookies: { almyty_chat_session: 'forged' } }), res),
      ).rejects.toMatchObject({ status: 404 });
      expect(hostedChat.findEndUser).toHaveBeenCalledWith(expect.anything(), 'forged');
      expect(hostedChat.resolveEndUser).not.toHaveBeenCalled();
    });

    it('on a surface that requires sign-in, a stranger gets the sign-in answer (401), as a new visitor would', async () => {
      hostedChat.findEndUser.mockResolvedValueOnce(null);
      hostedChat.requiresAuth.mockReturnValue(true);
      hostedChat.authMode.mockReturnValue('email_otp');
      hostedChat.isAuthorized.mockImplementation((_gw: any, eu: any) => !!eu.authProvider);
      await expect(controller.stream('acme', 'run-1', req(), res)).rejects.toMatchObject({ status: 401 });
      expect(hostedChat.resolveEndUser).not.toHaveBeenCalled();
    });

    it('counts each open against this visitor and this address, on the stream buckets', async () => {
      await controller.stream('acme', 'run-1', req({ cookies: { almyty_chat_session: 'abc' } }), res);
      expect(gatewayRateLimit.checkVisitorStream).toHaveBeenCalledWith(expect.objectContaining({ id: 'gw-1' }), {
        endUserId: 'eu-1',
        clientHash: expect.stringMatching(/^[0-9a-f]{32}$/),
      });
      // Watching replies is not charged as messages.
      expect(gatewayRateLimit.checkVisitor).not.toHaveBeenCalled();
      expect(gatewayRateLimit.check).not.toHaveBeenCalled();
    });

    it('over the limit: 429 with Retry-After, and nothing is streamed', async () => {
      gatewayRateLimit.checkVisitorStream.mockResolvedValueOnce({
        limited: true,
        code: 'VISITOR_RATE_LIMITED',
        message: 'Reconnecting too often from you (30 per minute). Please wait 12 seconds.',
        retryAfterSeconds: 12,
      });
      await expect(controller.stream('acme', 'run-1', req(), res)).rejects.toMatchObject({
        status: 429,
        response: { code: 'VISITOR_RATE_LIMITED' },
      });
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '12');
      expect(res.setHeader).not.toHaveBeenCalledWith('Content-Type', 'text/event-stream');
      expect(agentRuntimeService.subscribeRunEvents).not.toHaveBeenCalled();
    });

    it('over the limit, a browser EventSource gets the wait as a frame it can read, then the end', async () => {
      gatewayRateLimit.checkVisitorStream.mockResolvedValueOnce({
        limited: true,
        code: 'VISITOR_RATE_LIMITED',
        message: 'Reconnecting too often from you (30 per minute). Please wait 12 seconds.',
        retryAfterSeconds: 12,
      });
      await controller.stream('acme', 'run-1', req({ headers: { accept: 'text/event-stream' } }), res);
      const written = res.write.mock.calls.map((c: any[]) => c[0]).join('');
      expect(written).toBe(
        'retry: 12000\nevent: retry\ndata: ' +
          JSON.stringify({
            code: 'VISITOR_RATE_LIMITED',
            message: 'Reconnecting too often from you (30 per minute). Please wait 12 seconds.',
            retryAfterMs: 12000,
          }) +
          '\n\n',
      );
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '12');
      expect(res.end).toHaveBeenCalled();
      expect(hostedChat.runBelongsToEndUser).not.toHaveBeenCalled();
      expect(agentRuntimeService.subscribeRunEvents).not.toHaveBeenCalled();
    });

    it('a caller with no cookie is still counted by address', async () => {
      hostedChat.findEndUser.mockResolvedValueOnce(null);
      gatewayRateLimit.checkVisitorStream.mockResolvedValueOnce({ limited: true, code: 'VISITOR_RATE_LIMITED', retryAfterSeconds: 5 });
      await expect(controller.stream('acme', 'run-1', req(), res)).rejects.toMatchObject({ status: 429 });
      expect(gatewayRateLimit.checkVisitorStream).toHaveBeenCalledWith(expect.anything(), {
        endUserId: null,
        clientHash: expect.stringMatching(/^[0-9a-f]{32}$/),
      });
    });

    it('refuses to stream a run the visitor does not own', async () => {
      // A run id is a UUID, but it still arrives from the caller.
      hostedChat.runBelongsToEndUser.mockResolvedValueOnce(false);
      await expect(controller.stream('acme', 'run-9', req(), res)).rejects.toMatchObject({
        status: 404,
      });
      expect(res.setHeader).not.toHaveBeenCalledWith('Content-Type', 'text/event-stream');
    });

    it('sets the SSE headers and disables proxy buffering', async () => {
      await controller.stream('acme', 'run-1', req(), res);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream');
      // nginx would otherwise buffer the whole stream and deliver it at once.
      expect(res.setHeader).toHaveBeenCalledWith('X-Accel-Buffering', 'no');
      expect(agentRuntimeService.getRun).toHaveBeenCalledWith('run-1', 'org-1', 'agent-1');
    });

    const written = () => res.write.mock.calls.map(([frame]: [string]) => frame).join('');

    it('sends the final answer and completion from the cross-pod event channel', async () => {
      agentRuntimeService.subscribeRunEvents.mockImplementationOnce(async (_runId, handler) => {
        handler({ type: 'llm.started', data: { step: 0 } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'hel' } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'lo' } });
        handler({ type: 'llm.response', data: { step: 0, content: 'hello' } });
        handler({ type: 'run.completed', data: { output: 'hello' } });
      });

      await controller.stream('acme', 'run-1', req(), res);

      expect(agentRuntimeService.subscribeRunEvents).toHaveBeenCalledWith(
        'run-1',
        expect.any(Function),
        expect.any(AbortSignal),
      );
      const tokenFrames = res.write.mock.calls.map(([f]: [string]) => f).filter((f: string) => f.startsWith('event: token'));
      expect(tokenFrames).toEqual([`event: token\ndata: ${JSON.stringify({ content: 'hello' })}\n\n`]);
      expect(res.write).toHaveBeenCalledWith(expect.stringContaining('run.completed'));
      expect(res.end).toHaveBeenCalled();
    });

    /**
     * Every step of an autonomous run streams its model output. A step
     * that goes on to call tools narrates what it is about to look up and
     * what the last tool returned; that is the agent's working, not its
     * answer, and a public visitor used to receive it token by token.
     */
    it('does not send a visitor the output of a step that called tools', async () => {
      agentRuntimeService.subscribeRunEvents.mockImplementationOnce(async (_runId, handler) => {
        handler({ type: 'llm.chunk', data: { step: 0, content: 'Looking up account 4411 for jane@corp.test' } });
        handler({
          type: 'llm.response',
          data: { step: 0, content: 'Looking up account 4411 for jane@corp.test', toolCalls: [{ id: 't1', name: 'crm_lookup' }] },
        });
        handler({ type: 'tool.started', data: { step: 0, toolCallId: 't1', tool: 'crm_lookup' } });
        handler({ type: 'tool.result', data: { step: 0, toolCallId: 't1', tool: 'crm_lookup', success: true } });
        handler({ type: 'llm.chunk', data: { step: 1, content: 'Internal: tier=gold, margin 41%. ' } });
        handler({
          type: 'llm.response',
          data: { step: 1, content: 'Internal: tier=gold, margin 41%. ', toolCalls: [{ id: 't2', name: 'notes' }] },
        });
        handler({ type: 'llm.chunk', data: { step: 2, content: 'Your order ships Monday.' } });
        handler({ type: 'llm.response', data: { step: 2, content: 'Your order ships Monday.' } });
        handler({ type: 'run.completed', data: { output: 'Your order ships Monday.' } });
      });

      await controller.stream('acme', 'run-1', req(), res);

      expect(written()).not.toContain('4411');
      expect(written()).not.toContain('margin');
      expect(written()).not.toContain('crm_lookup');
      expect(written()).toContain(JSON.stringify({ content: 'Your order ships Monday.' }));
      expect(written()).toContain('run.completed');
    });

    const tokens = () =>
      res.write.mock.calls
        .map(([frame]: [string]) => frame)
        .filter((frame: string) => frame.startsWith('event: token'))
        .map((frame: string) => JSON.parse(frame.split('data: ')[1]).content);

    it('streams a text step token by token once the provider says it is one, ending on the exact answer', async () => {
      agentRuntimeService.subscribeRunEvents.mockImplementationOnce(async (_runId, handler) => {
        handler({ type: 'llm.started', data: { step: 0 } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'Your ' } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'order ' } });
        handler({ type: 'llm.step_kind', data: { step: 0, kind: 'text' } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'ships ' } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'Monday.' } });
        handler({ type: 'llm.response', data: { step: 0, content: 'Your order ships Monday.' } });
        handler({ type: 'run.completed', data: { output: 'Your order ships Monday.' } });
      });

      await controller.stream('acme', 'run-1', req(), res);

      expect(tokens()).toEqual(['Your ', 'order ', 'ships ', 'Monday.']);
      expect(tokens().join('')).toBe('Your order ships Monday.');
      expect(written()).not.toContain('event: reset');
    });

    it('holds a step until its kind is known, so nothing streams before the verdict', async () => {
      agentRuntimeService.subscribeRunEvents.mockImplementationOnce(async (_runId, handler) => {
        handler({ type: 'llm.chunk', data: { step: 0, content: 'Checking the CRM' } });
        // Nothing may have gone out yet: the step could still call a tool.
        expect(res.write).not.toHaveBeenCalledWith(expect.stringContaining('Checking'));
        handler({ type: 'llm.step_kind', data: { step: 0, kind: 'tool' } });
        handler({ type: 'run.completed', data: {} });
      });

      await controller.stream('acme', 'run-1', req(), res);
      expect(written()).not.toContain('Checking');
    });

    /**
     * A Claude message can open with a text block and then a tool_use
     * block; the text is narration, streamed before the tool call is
     * visible. The provider only says `tool` once the tool_use block
     * opens, after that text.
     */
    it('drops the narration of a step that turns out to call tools, text first and tool_use after', async () => {
      agentRuntimeService.subscribeRunEvents.mockImplementationOnce(async (_runId, handler) => {
        handler({ type: 'llm.started', data: { step: 0 } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'Looking up account 4411' } });
        handler({ type: 'llm.chunk', data: { step: 0, content: ' for jane@corp.test' } });
        handler({ type: 'llm.step_kind', data: { step: 0, kind: 'tool' } });
        handler({
          type: 'llm.response',
          data: { step: 0, content: 'Looking up account 4411 for jane@corp.test', toolCalls: [{ id: 't1', name: 'crm_lookup' }] },
        });
        handler({ type: 'tool.started', data: { step: 0, toolCallId: 't1', tool: 'crm_lookup' } });
        handler({ type: 'llm.started', data: { step: 1 } });
        handler({ type: 'llm.chunk', data: { step: 1, content: 'Your order ' } });
        handler({ type: 'llm.chunk', data: { step: 1, content: 'ships Monday.' } });
        handler({ type: 'llm.step_kind', data: { step: 1, kind: 'text' } });
        handler({ type: 'llm.response', data: { step: 1, content: 'Your order ships Monday.' } });
        handler({ type: 'run.completed', data: { output: 'Your order ships Monday.' } });
      });

      await controller.stream('acme', 'run-1', req(), res);

      expect(written()).not.toContain('4411');
      expect(written()).not.toContain('jane@corp.test');
      expect(written()).not.toContain('crm_lookup');
      expect(tokens()).toEqual(['Your order ', 'ships Monday.']);
    });

    it('retracts what it streamed if the response contradicts the verdict', async () => {
      agentRuntimeService.subscribeRunEvents.mockImplementationOnce(async (_runId, handler) => {
        handler({ type: 'llm.step_kind', data: { step: 0, kind: 'text' } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'Draft' } });
        handler({ type: 'llm.response', data: { step: 0, content: 'Draft', toolCalls: [{ id: 't1', name: 'x' }] } });
        handler({ type: 'run.completed', data: {} });
      });

      await controller.stream('acme', 'run-1', req(), res);

      const frames = res.write.mock.calls.map(([frame]: [string]) => frame);
      expect(frames.indexOf('event: reset\ndata: {}\n\n')).toBeGreaterThan(
        frames.findIndex((f: string) => f.includes('Draft')),
      );
    });

    it('retracts a step an earlier attempt streamed when the step starts over', async () => {
      agentRuntimeService.subscribeRunEvents.mockImplementationOnce(async (_runId, handler) => {
        handler({ type: 'llm.started', data: { step: 2 } });
        handler({ type: 'llm.step_kind', data: { step: 2, kind: 'text' } });
        handler({ type: 'llm.chunk', data: { step: 2, content: 'first try' } });
        handler({ type: 'llm.started', data: { step: 2 } });
        handler({ type: 'llm.chunk', data: { step: 2, content: 'Calling a tool now' } });
        handler({ type: 'llm.step_kind', data: { step: 2, kind: 'tool' } });
        handler({ type: 'run.completed', data: {} });
      });

      await controller.stream('acme', 'run-1', req(), res);

      expect(written()).toContain('event: reset');
      expect(written()).not.toContain('Calling a tool now');
    });

    it('sends what the stream did not carry when the response has more', async () => {
      agentRuntimeService.subscribeRunEvents.mockImplementationOnce(async (_runId, handler) => {
        handler({ type: 'llm.step_kind', data: { step: 0, kind: 'text' } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'Ships ' } });
        handler({ type: 'llm.response', data: { step: 0, content: 'Ships Monday.' } });
        handler({ type: 'run.completed', data: {} });
      });

      await controller.stream('acme', 'run-1', req(), res);

      expect(tokens()).toEqual(['Ships ', 'Monday.']);
    });

    it('does not stream an unverified candidate answer to a public visitor', async () => {
      agentRuntimeService.getRun.mockResolvedValueOnce({
        id: 'run-1',
        status: 'running',
        agent: {
          agentConfig: {
            verify: { enabled: true, checkers: [{ name: 'accuracy' }] },
          },
        },
      });
      agentRuntimeService.subscribeRunEvents.mockImplementationOnce(async (_runId, handler) => {
        handler({ type: 'llm.started', data: { step: 0 } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'rejected ' } });
        handler({ type: 'llm.step_kind', data: { step: 0, kind: 'text' } });
        handler({ type: 'llm.chunk', data: { step: 0, content: 'draft' } });
        handler({ type: 'llm.response', data: { step: 0, content: 'rejected draft' } });
        handler({ type: 'run.completed', data: { output: 'verified answer' } });
      });

      await controller.stream('acme', 'run-1', req(), res);

      // Not even once the provider has called the step a text step.
      expect(written()).not.toContain('rejected');
      expect(written()).not.toContain('draft');
      expect(written()).not.toContain('event: token');
      expect(res.write).toHaveBeenCalledWith(expect.stringContaining('run.completed'));
    });
  });

  describe('replaying a conversation', () => {
    it('loads it through the ownership-scoped lookup', async () => {
      const result = await controller.messages('acme', 'conv-1', req(), res);
      expect(hostedChat.findConversation).toHaveBeenCalledWith(endUser, 'conv-1');
      expect(result.data.conversationId).toBe('conv-1');
    });

    it('404s on another visitor conversation', async () => {
      hostedChat.findConversation.mockRejectedValueOnce(new NotFoundException());
      await expect(controller.messages('acme', 'nope', req(), res)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('names the reply still being written, so a reopened page can follow it live', async () => {
      hostedChat.openRunOf.mockResolvedValueOnce('run-7');
      const result = await controller.messages('acme', 'conv-1', req(), res);
      expect(hostedChat.openRunOf).toHaveBeenCalledWith(expect.objectContaining({ id: 'conv-1' }));
      expect(result.data.openRunId).toBe('run-7');
    });

    it('names none when every reply in it is finished', async () => {
      const result = await controller.messages('acme', 'conv-1', req(), res);
      expect(result.data.openRunId).toBeNull();
    });
  });

  describe('attachments', () => {
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
    let files: any;
    let reader: ChannelAttachmentReader;
    let dir: string;

    const upload = (bytes: Buffer, originalname: string, mimetype: string) => {
      const path = join(dir, `upload-${Math.random().toString(16).slice(2)}`);
      writeFileSync(path, bytes);
      return { path, originalname, mimetype, size: bytes.length };
    };

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'hosted-attach-'));
      files = {
        storeBytes: jest.fn(async (_org: string, bytes: Buffer, file: any, options: any) => ({
          id: 'up-1',
          name: file.name,
          mimeType: file.mimeType,
          size: bytes.length,
          metadata: options.metadata,
        })),
        findUnsentUploads: jest.fn(async () => [{ id: 'up-1', name: 'box.png', mimeType: 'image/png', size: 72, extractedText: null }]),
        attachToConversation: jest.fn(async () => undefined),
      };
      reader = new ChannelAttachmentReader(new TextExtractorService(), files);
      controller = new HostedChatController(hostedChat, gatewayRateLimit, agentRuntimeService, undefined, reader, files);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('stores an image the visitor uploads, filed under the surface and the visitor, within the limits', async () => {
      const out = await controller.uploadAttachment('acme', upload(PNG, 'box.png', 'image/png'), req(), res);
      expect(out).toEqual({ success: true, data: { id: 'up-1', name: 'box.png', mimeType: 'image/png', size: 72 } });
      expect(files.storeBytes.mock.calls[0][3].metadata).toEqual({ source: 'web_chat_upload', gatewayId: 'gw-1', endUserId: 'eu-1' });
      expect(gatewayRateLimit.check).toHaveBeenCalled();
      expect(gatewayRateLimit.checkVisitor).toHaveBeenCalledWith(expect.objectContaining({ id: 'gw-1' }), expect.objectContaining({ endUserId: 'eu-1' }));
    });

    it('refuses what a model cannot take, and a visitor over their share, and stores nothing', async () => {
      const html = await controller.uploadAttachment('acme', upload(Buffer.from('<script>x</script>'), 'x.html', 'text/html'), req(), res).catch((e) => e);
      expect(html).toBeInstanceOf(BadRequestException);

      gatewayRateLimit.checkVisitor.mockResolvedValue({ limited: true, code: 'VISITOR_RATE_LIMITED', message: 'slow down' });
      const limited = await controller.uploadAttachment('acme', upload(PNG, 'box.png', 'image/png'), req(), res).catch((e) => e);
      expect(limited.getStatus()).toBe(429);
      expect(files.storeBytes).not.toHaveBeenCalled();
    });

    it('applies the auth gate to uploads', async () => {
      hostedChat.requiresAuth.mockReturnValue(true);
      hostedChat.isAuthorized.mockReturnValue(false);
      const failure = await controller.uploadAttachment('acme', upload(PNG, 'box.png', 'image/png'), req(), res).catch((e) => e);
      expect(failure.getStatus()).toBe(401);
      expect(files.storeBytes).not.toHaveBeenCalled();
    });

    it('sends the uploads a message names by reference, and files them under its conversation', async () => {
      await controller.postMessage('acme', { message: 'Is this damaged?', attachmentIds: ['up-1'] }, req(), res);
      expect(files.findUnsentUploads).toHaveBeenCalledWith('org-1', ['up-1'], { gatewayId: 'gw-1', endUserId: 'eu-1' });
      const [, , , input, options] = agentRuntimeService.startRun.mock.calls[0];
      expect(input).toBe('Is this damaged?\n\n[Attachment: box.png (image/png, 72 B)]');
      expect(options.attachments).toEqual([{ type: 'file', fileId: 'up-1', mimeType: 'image/png', name: 'box.png', size: 72 }]);
      expect(files.attachToConversation).toHaveBeenCalledWith('org-1', ['up-1'], 'conv-1', 'run-1');
    });

    it('takes a message that is only a file, titled by the file', async () => {
      await controller.postMessage('acme', { attachmentIds: ['up-1'] }, req(), res);
      expect(hostedChat.startConversation).toHaveBeenCalledWith(expect.anything(), endUser, 'box.png');
    });

    it('refuses ids that are not this visitor\'s unsent uploads, before anything is created', async () => {
      files.findUnsentUploads.mockResolvedValue(null);
      const failure = await controller.postMessage('acme', { message: 'hi', attachmentIds: ['someone-elses'] }, req(), res).catch((e) => e);
      expect(failure).toBeInstanceOf(BadRequestException);
      expect(hostedChat.startConversation).not.toHaveBeenCalled();
      expect(agentRuntimeService.startRun).not.toHaveBeenCalled();
    });

    it('refuses more than five, or ids that are not strings', async () => {
      await expect(controller.postMessage('acme', { message: 'hi', attachmentIds: ['1', '2', '3', '4', '5', '6'] }, req(), res)).rejects.toThrow(
        'at most 5 attachments per message',
      );
      await expect(controller.postMessage('acme', { message: 'hi', attachmentIds: [{ id: 'x' }] }, req(), res)).rejects.toThrow(BadRequestException);
    });
  });

  describe('visitor settings, recorded run and setup', () => {
    const saved = [{ key: 'travelMinutes', label: 'Travel time', unit: 'minutes', value: 60, source: 'saved' }];

    it("hands the visitor's settings to the run, read when the message arrives", async () => {
      hostedChat.settingsForRun.mockResolvedValue(saved);
      await controller.postMessage('acme', { message: 'Landing 09:20, meeting 10:00' }, req(), res);
      expect(hostedChat.settingsForRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'gw-1' }), endUser);
      const options = agentRuntimeService.startRun.mock.calls[0][4];
      expect(options.metadata.visitorSettings).toEqual(saved);
      // The visitor's words go to the run as they wrote them: the settings travel beside them.
      expect(agentRuntimeService.startRun.mock.calls[0][3]).toBe('Landing 09:20, meeting 10:00');
    });

    it('puts no settings on a run when the chat offers none', async () => {
      await controller.postMessage('acme', { message: 'hi' }, req(), res);
      expect(agentRuntimeService.startRun.mock.calls[0][4].metadata).not.toHaveProperty('visitorSettings');
    });

    it('saves settings for the visitor behind the cookie, counted against their own limit', async () => {
      hostedChat.saveVisitorSettings.mockResolvedValue({ fields: [], values: { travelMinutes: 60 } });
      const out = await controller.saveSettings('acme', { values: { travelMinutes: 60 } }, req(), res);
      expect(hostedChat.saveVisitorSettings).toHaveBeenCalledWith(expect.objectContaining({ id: 'gw-1' }), endUser, { travelMinutes: 60 });
      expect(gatewayRateLimit.checkVisitor).toHaveBeenCalled();
      expect(out.data.values).toEqual({ travelMinutes: 60 });
    });

    it('refuses a save over the visitor limit and saves nothing', async () => {
      gatewayRateLimit.checkVisitor.mockResolvedValue({ limited: true, code: 'VISITOR_RATE_LIMITED', message: 'Too many', retryAfterSeconds: 9 });
      const failure = await controller.saveSettings('acme', { values: { travelMinutes: 60 } }, req(), res).catch((e) => e);
      expect(failure.getStatus()).toBe(429);
      expect(hostedChat.saveVisitorSettings).not.toHaveBeenCalled();
    });

    it('a chat that requires sign-in shows its recorded run and setup to signed-in visitors only', async () => {
      hostedChat.requiresAuth.mockReturnValue(true);
      hostedChat.isAuthorized.mockReturnValue(false);
      hostedChat.findEndUser.mockResolvedValue(null);
      const failure = await controller.recordedRun('acme', req(), res).catch((e) => e);
      expect(failure.getStatus()).toBe(401);
      expect(hostedChat.recordedRun).not.toHaveBeenCalled();
      const setupFailure = await controller.setup('acme', req(), res).catch((e) => e);
      expect(setupFailure.getStatus()).toBe(401);
    });

    it('serves the recorded run of a public chat without making a visitor', async () => {
      hostedChat.recordedRun.mockResolvedValue({ status: 'completed', input: 'x' });
      const out = await controller.recordedRun('acme', req(), res);
      expect(out.data).toEqual({ status: 'completed', input: 'x' });
      expect(hostedChat.resolveEndUser).not.toHaveBeenCalled();
    });
  });
});
