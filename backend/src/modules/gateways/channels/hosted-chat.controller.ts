import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  Optional,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { Public } from '../../../common/decorators/public.decorator';
import { HostedChatService } from './hosted-chat.service';
import type { Gateway } from '../../../entities/gateway.entity';
import type { EndUser } from '../../../entities/end-user.entity';

import { GatewayRateLimitService } from '../gateway-rate-limit.service';
import { AgentRuntimeService } from '../../agents/agent-runtime.service';
import { hostedChatConfigFrom, slugFromHost } from './hosted-chat.config';
import { trustedClientIp } from '../../../common/security/client-ip';
import { secureCookies } from '../../../common/security/insecure-http';
import { gatewayPrincipal } from '../../../common/authorization/execution-access.service';
import { ChannelPolicyService, withChannelPolicy } from '../channel-policy.service';
import { ChannelAttachmentReader, attachmentIdsFrom, type ReadAttachments } from './channel-attachments.service';
import { FilesService } from '../../files/files.service';
import { TempFileInterceptor } from '../../files/temp-upload';
import { readFile } from 'fs/promises';
import { visitorResumeOf } from '../../agents/run-stream-position';
import { FINISHED_RUN, refuseVisitorStream, streamVisitorReply } from './visitor-reply-stream';

/**
 * The public API behind {slug}.almyty.app.
 *
 * Every route here is unauthenticated by design and reachable by anyone
 * on the internet, so each one resolves the surface by slug first, then
 * resolves the visitor from their own cookie, and only ever operates on
 * rows already scoped to that pair. Nothing accepts an organization,
 * agent or end-user id from the caller.
 */
@Controller('public/chat')
@ApiTags('Hosted chat')
@Public()
export class HostedChatController {
  /** Anonymous sessions outlive a browser restart but not forever. */
  static readonly SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

  /** A run that has ended, and the reason its stream gives (visitor-reply-stream.ts). */
  static readonly FINISHED = FINISHED_RUN;

  constructor(
    private readonly hostedChat: HostedChatService,
    private readonly gatewayRateLimit: GatewayRateLimitService,
    private readonly agentRuntimeService: AgentRuntimeService,
    // The channel this chat is, resolved on its agent: its per-run cost cap, spend cap
    // and whether visitor conversations may reach shared memory. Optional
    // only so positional unit specs construct the controller; Nest always
    // injects it (channel-policy.guard.spec.ts).
    @Optional() private readonly channelPolicy?: ChannelPolicyService,
    // Files a visitor sends with a message: stored, checked, and handed to
    // the agent by reference. Optional for positional specs; Nest injects them.
    @Optional() private readonly attachments?: ChannelAttachmentReader,
    @Optional() private readonly files?: FilesService,
  ) {}

  /**
   * Attach the session cookie when a visitor is new.
   *
   * httpOnly so page scripts cannot read it, sameSite lax so a link from
   * elsewhere still lands logged in, and no explicit Domain so the
   * browser scopes it to the tenant's own host. That last detail is what
   * stops one tenant's chat app seeing another's session.
   */
  private setSessionCookie(res: Response, issued: string | null): void {
    if (!issued) return;
    res.cookie(HostedChatService.SESSION_COOKIE, issued, {
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookies(),
      maxAge: HostedChatController.SESSION_MAX_AGE_MS,
      path: '/',
    });
  }

  /**
   * Refuse a visitor the surface requires to be signed in. 401 with a
   * stable code; the page knows the auth mode from branding and shows the
   * matching sign-in. An SSO surface on an org without the entitlement
   * closes rather than opening up.
   */
  private async requireVisitor(gateway: Gateway, endUser: EndUser): Promise<void> {
    if (!this.hostedChat.requiresAuth(gateway)) return;
    if (!(await this.hostedChat.authModeAvailable(gateway))) {
      throw new HttpException(
        { code: 'AUTH_MODE_UNAVAILABLE', message: 'This chat requires a sign-in method its organization is not entitled to.' },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    if (this.hostedChat.isAuthorized(gateway, endUser)) return;
    throw new HttpException(
      { code: 'AUTH_REQUIRED', message: 'Sign in to use this chat.', authMode: this.hostedChat.authMode(gateway) },
      HttpStatus.UNAUTHORIZED,
    );
  }

  private sessionFrom(req: Request): string | undefined {

    return (req as any).cookies?.[HostedChatService.SESSION_COOKIE];
  }

  /**
   * The visitor's address, as the outermost trusted proxy saw it.
   *
   * This used to take the leftmost X-Forwarded-For entry: the one hop in
   * that header the caller writes. Since the per-IP bucket is keyed on
   * the result, and this surface starts an LLM run on the tenant's own
   * provider keys, that let one caller mint a fresh counter per request
   * with `X-Forwarded-For: <anything>`. trustedClientIp counts from the
   * right instead; see its doc comment for TRUSTED_PROXY_HOPS.
   */
  private clientIp(req: Request): string | undefined {
    return trustedClientIp(req as any);
  }

  /**
   * Resolve the surface a request is for, by Host header.
   *
   * A Tier 2 custom domain has no slug in its URL, so the browser asks
   * for `/public/chat/by-host` and the server works out which surface
   * that hostname belongs to. Declared before the ':slug' route because
   * Nest matches in declaration order and 'by-host' would otherwise be
   * read as a slug.
   */
  @Get('by-host')
  @ApiOperation({ summary: 'Resolve a hosted chat surface from the Host header' })
  async byHost(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '');

    // A subdomain of our own base domain is Tier 1 and resolves by slug.
    const slug = slugFromHost(host);
    const gateway = slug
      ? await this.hostedChat.findBySlug(slug)
      : await this.hostedChat.findByCustomDomain(host.split(':')[0]);

    if (!gateway) throw new HttpException('Chat app not found', HttpStatus.NOT_FOUND);

    res.setHeader('Cache-Control', 'public, max-age=30');
    // Vary on Host: the same path returns a different tenant's branding
    // per hostname, and a shared cache must not conflate them.
    res.setHeader('Vary', 'Host, X-Forwarded-Host');
    return {
      success: true,
      data: {
        ...(await this.hostedChat.publicBranding(gateway)),
        slug: hostedChatConfigFrom(gateway.configuration).slug,
      },
    };
  }

  @Get(':slug')
  @ApiOperation({ summary: 'Branding and greeting for a hosted chat app' })
  async branding(@Param('slug') slug: string, @Res({ passthrough: true }) res: Response) {
    const gateway = await this.hostedChat.findBySlug(slug);
    // Short cache: branding changes should show up quickly after a save,
    // but this is the first request of every page load.
    res.setHeader('Cache-Control', 'public, max-age=30');
    return { success: true, data: await this.hostedChat.publicBranding(gateway) };
  }

  @Get(':slug/me')
  @ApiOperation({ summary: 'Who this visitor is, and whether the surface admits them' })
  async me(
    @Param('slug') slug: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const gateway = await this.hostedChat.findBySlug(slug);
    const { endUser, issuedSessionKey } = await this.hostedChat.resolveEndUser(
      gateway,
      this.sessionFrom(req),
      this.clientIp(req),
    );
    this.setSessionCookie(res, issuedSessionKey);
    const authMode = this.hostedChat.authMode(gateway);
    return {
      success: true,
      data: {
        authMode,
        available: await this.hostedChat.authModeAvailable(gateway),
        authenticated: this.hostedChat.isAuthorized(gateway, endUser),
        email: endUser.email ?? null,
        displayName: endUser.displayName ?? null,
      },
    };
  }

  @Delete(':slug/conversations/:conversationId')
  @ApiOperation({ summary: 'Delete one of this visitor conversations' })
  async deleteConversation(
    @Param('slug') slug: string,
    @Param('conversationId') conversationId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { gateway, endUser } = await this.admitted(slug, req, res);
    this.requireVisitorRight(gateway, 'visitorCanDelete');
    await this.hostedChat.deleteConversation(endUser, conversationId);
    return { success: true };
  }

  @Delete(':slug/me')
  @ApiOperation({ summary: 'Erase everything this chat holds about the visitor' })
  async deleteMe(@Param('slug') slug: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { gateway, endUser } = await this.admitted(slug, req, res);
    this.requireVisitorRight(gateway, 'visitorCanDelete');
    await this.hostedChat.deleteVisitor(gateway, endUser);
    res.clearCookie(HostedChatService.SESSION_COOKIE, { path: '/' });
    return { success: true };
  }

  @Get(':slug/export')
  @ApiOperation({ summary: 'Download everything this chat holds about the visitor' })
  async exportMe(@Param('slug') slug: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { gateway, endUser } = await this.admitted(slug, req, res);
    this.requireVisitorRight(gateway, 'visitorCanExport');
    // The expensive one: a visitor's whole history in one response.
    const own = await this.gatewayRateLimit.checkVisitor(gateway, {
      endUserId: endUser.id,
      clientHash: HostedChatService.hashClient(this.clientIp(req)),
    });
    if (own.limited) {
      if (own.retryAfterSeconds) res.setHeader('Retry-After', String(own.retryAfterSeconds));
      throw new HttpException({ code: own.code ?? 'VISITOR_RATE_LIMITED', message: own.message }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const data = await this.hostedChat.exportVisitor(gateway, endUser);
    res.setHeader('Content-Disposition', `attachment; filename="${slug}-my-data.json"`);
    return data;
  }

  /** The shared preamble: resolve the surface and the visitor, issue the cookie, apply the auth gate. */
  private async admitted(slug: string, req: Request, res: Response): Promise<{ gateway: Gateway; endUser: EndUser }> {
    const gateway = await this.hostedChat.findBySlug(slug);
    const { endUser, issuedSessionKey } = await this.hostedChat.resolveEndUser(
      gateway,
      this.sessionFrom(req),
      this.clientIp(req),
    );
    this.setSessionCookie(res, issuedSessionKey);
    await this.requireVisitor(gateway, endUser);
    return { gateway, endUser };
  }

  /** A product may switch visitor self-service off; say so with a stable code. */
  private requireVisitorRight(gateway: Gateway, right: 'visitorCanDelete' | 'visitorCanExport'): void {
    if (hostedChatConfigFrom(gateway.configuration)[right]) return;
    throw new HttpException(
      { code: 'VISITOR_RIGHT_DISABLED', message: 'This chat does not offer that. Please contact the operator of this app.' },
      HttpStatus.FORBIDDEN,
    );
  }

  @Get(':slug/conversations')
  @ApiOperation({ summary: 'This visitor conversations' })
  async listConversations(
    @Param('slug') slug: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const gateway = await this.hostedChat.findBySlug(slug);
    const { endUser, issuedSessionKey } = await this.hostedChat.resolveEndUser(
      gateway,
      this.sessionFrom(req),
      this.clientIp(req),
    );
    this.setSessionCookie(res, issuedSessionKey);

    await this.requireVisitor(gateway, endUser);
    const conversations = await this.hostedChat.listConversations(endUser);

    return {
      success: true,
      data: conversations.map((c) => ({ id: c.id, title: c.title, createdAt: c.createdAt })),
    };
  }

  /**
   * The run this chat shows first, if its owner picked one: what it was
   * asked, when, and what it answered or the error it stopped on. The page
   * labels it a recorded test run (web-chat-extras.ts). Read by anyone who
   * may open the chat; it makes no visitor.
   */
  @Get(':slug/recorded-run')
  @ApiOperation({ summary: 'The recorded test run this chat shows first' })
  async recordedRun(@Param('slug') slug: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const gateway = await this.hostedChat.findBySlug(slug);
    if (this.hostedChat.requiresAuth(gateway)) {
      const endUser = await this.hostedChat.findEndUser(gateway, this.sessionFrom(req));
      await this.requireVisitor(gateway, endUser ?? ({ authProvider: null } as EndUser));
    }
    res.setHeader('Cache-Control', 'public, max-age=30');
    return { success: true, data: await this.hostedChat.recordedRun(gateway) };
  }

  /** How the agent is set up, when this chat shows it (web-chat-setup.ts); 404 otherwise. */
  @Get(':slug/setup')
  @ApiOperation({ summary: 'How the agent behind this chat is set up, when its owner shows it' })
  async setup(@Param('slug') slug: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const gateway = await this.hostedChat.findBySlug(slug);
    if (this.hostedChat.requiresAuth(gateway)) {
      const endUser = await this.hostedChat.findEndUser(gateway, this.sessionFrom(req));
      await this.requireVisitor(gateway, endUser ?? ({ authProvider: null } as EndUser));
    }
    res.setHeader('Cache-Control', 'public, max-age=30');
    return { success: true, data: await this.hostedChat.setupOf(gateway) };
  }

  /**
   * A short-lived opaque token carrying this visitor's settings into the
   * agent they get when they sign up: the page puts it in the sign-up link
   * (`?template=<id>&handoff=<token>`). Null when the chat has nothing to
   * carry. See template-handoff.ts.
   */
  @Get(':slug/handoff')
  @ApiOperation({ summary: "A token that carries this visitor's settings into sign-up" })
  async handoff(@Param('slug') slug: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { gateway, endUser } = await this.admitted(slug, req, res);
    res.setHeader('Cache-Control', 'no-store');
    return { success: true, data: await this.hostedChat.handoffFor(gateway, endUser) };
  }

  /** The settings this chat lets a visitor change, and this visitor's values. */
  @Get(':slug/settings')
  @ApiOperation({ summary: 'The settings this visitor may change, with their values' })
  async settings(@Param('slug') slug: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { gateway, endUser } = await this.admitted(slug, req, res);
    return { success: true, data: await this.hostedChat.visitorSettings(gateway, endUser) };
  }

  /**
   * Save some of this visitor's settings. They hold for every later
   * message and conversation, and after the page is closed and reopened.
   * Counted against the visitor's own limit, like a message.
   */
  @Put(':slug/settings')
  @ApiOperation({ summary: 'Save this visitor settings' })
  async saveSettings(
    @Param('slug') slug: string,
    @Body() body: { values?: unknown },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { gateway, endUser } = await this.admitted(slug, req, res);
    const own = await this.gatewayRateLimit.checkVisitor(gateway, {
      endUserId: endUser.id,
      clientHash: HostedChatService.hashClient(this.clientIp(req)),
    });
    if (own.limited) {
      if (own.retryAfterSeconds) res.setHeader('Retry-After', String(own.retryAfterSeconds));
      throw new HttpException({ code: own.code ?? 'VISITOR_RATE_LIMITED', message: own.message }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return { success: true, data: await this.hostedChat.saveVisitorSettings(gateway, endUser, body?.values) };
  }

  /**
   * Upload a file to send with the next message: an image, a PDF or a text
   * file, up to ChannelAttachmentReader.MAX_BYTES. The same surface and
   * visitor limits as a message apply, so uploads cannot be used to get
   * round them. The file waits for the message that names it
   * (`attachmentIds`); one never sent is removed a day later.
   */
  @Post(':slug/attachments')
  @ApiOperation({ summary: 'Upload a file to send with the next message' })
  // ChannelAttachmentReader.MAX_BYTES, written out: the upload guard reads the cap as a literal.
  @UseInterceptors(TempFileInterceptor('file', 10 * 1024 * 1024))
  async uploadAttachment(
    @Param('slug') slug: string,
    @UploadedFile() file: any,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!this.attachments) throw new NotFoundException('Attachments are not available here.');
    if (!file?.path) throw new BadRequestException('file is required');

    const gateway = await this.hostedChat.findBySlug(slug);
    const rate = await this.gatewayRateLimit.check(gateway);
    if (rate.limited) {
      if (rate.retryAfterSeconds) res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      throw new HttpException(
        { code: rate.code ?? 'SURFACE_RATE_LIMITED', message: rate.message ?? 'This chat is busy right now, please try again shortly.' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const { endUser, issuedSessionKey } = await this.hostedChat.resolveEndUser(gateway, this.sessionFrom(req), this.clientIp(req));
    this.setSessionCookie(res, issuedSessionKey);
    await this.requireVisitor(gateway, endUser);
    const own = await this.gatewayRateLimit.checkVisitor(gateway, {
      endUserId: endUser.id,
      clientHash: HostedChatService.hashClient(this.clientIp(req)),
    });
    if (own.limited) {
      if (own.retryAfterSeconds) res.setHeader('Retry-After', String(own.retryAfterSeconds));
      throw new HttpException(
        { code: own.code ?? 'VISITOR_RATE_LIMITED', message: own.message ?? 'Too many messages. Please wait a moment.' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // At most the multer cap, already on disk (files/temp-upload.ts).
    const bytes = await readFile(file.path);
    const stored = await this.attachments.storeUpload(
      bytes,
      file.originalname,
      file.mimetype,
      { organizationId: gateway.organizationId, agentId: gateway.agentId ?? null, gatewayId: gateway.id, endUserId: endUser.id },
      'web_chat_upload',
    );
    if ('refused' in stored) throw new BadRequestException(stored.refused);
    return { success: true, data: stored };
  }

  /** The visitor's unsent uploads a message names, as the agent gets them; 400 when any is not theirs. */
  private async uploadedFiles(gateway: Gateway, endUser: EndUser, ids: string[]): Promise<ReadAttachments> {
    if (!ids.length) return { lines: [], parts: [], fileIds: [] };
    const files = this.files
      ? await this.files.findUnsentUploads(gateway.organizationId, ids, { gatewayId: gateway.id, endUserId: endUser.id })
      : null;
    if (!files) throw new BadRequestException('An attachment was not found. Upload it again.');
    return ChannelAttachmentReader.fromFiles(files);
  }

  @Post(':slug/messages')
  @ApiOperation({ summary: 'Send a message to the hosted agent' })
  async postMessage(
    @Param('slug') slug: string,
    @Body() body: { message?: string; conversationId?: string; attachmentIds?: unknown },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    const attachmentIds = attachmentIdsFrom(body?.attachmentIds);
    if (!message && !attachmentIds.length) throw new BadRequestException('message is required');
    if (message.length > 4000) {
      throw new BadRequestException('message too long (max 4000 chars)');
    }

    const gateway = await this.hostedChat.findBySlug(slug);

    // Surface-level ceiling first: it protects the tenant's spend even
    // when a single visitor is behaving.
    const rate = await this.gatewayRateLimit.check(gateway);
    if (rate.limited) {
      if (rate.retryAfterSeconds) res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      throw new HttpException(
        { code: rate.code ?? 'SURFACE_RATE_LIMITED', message: rate.message ?? 'This chat is busy right now, please try again shortly.' },
        HttpStatus.TOO_MANY_REQUESTS,
      );

    }

    const { endUser, issuedSessionKey } = await this.hostedChat.resolveEndUser(
      gateway,
      this.sessionFrom(req),
      this.clientIp(req),
    );
    this.setSessionCookie(res, issuedSessionKey);
    await this.requireVisitor(gateway, endUser);

    // This visitor's own share. The surface ceiling above is for the
    // product as a whole; this is what keeps one person (or one address)
    // from spending everyone else's.
    const own = await this.gatewayRateLimit.checkVisitor(gateway, {
      endUserId: endUser.id,
      clientHash: HostedChatService.hashClient(this.clientIp(req)),
    });
    if (own.limited) {
      if (own.retryAfterSeconds) res.setHeader('Retry-After', String(own.retryAfterSeconds));
      throw new HttpException(
        { code: own.code ?? 'VISITOR_RATE_LIMITED', message: own.message ?? 'Too many messages. Please wait a moment.' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // The spend allowance this channel draws on, across every visitor. A
    // visitor inside their share is still refused once that allowance is
    // spent for the day (or month), with a sentence rather than a number.
    const policy = this.channelPolicy ? await this.channelPolicy.admit(gateway) : null;

    // The files this message names: the visitor's own uploads to this
    // surface, not sent yet. Checked before anything is created, so a bad
    // id costs nothing.
    const sent = await this.uploadedFiles(gateway, endUser, attachmentIds);
    const input = ChannelAttachmentReader.textWith(message, sent.lines);
    // The visitor's own settings, read now so a value saved a moment ago
    // holds for this message.
    const visitorSettings = await this.hostedChat.settingsForRun(gateway, endUser);
    const conversation = body?.conversationId
      ? await this.hostedChat.findConversation(endUser, body.conversationId)
      : await this.hostedChat.startConversation(gateway, endUser, message || sent.parts[0]?.name || 'Attachment');

    const run = await this.agentRuntimeService.startRun(
      gateway.agentId,
      gateway.organizationId,
      // No dashboard user started this. Attributing the visitor through
      // `userId` used to write their id into a column that references
      // `users`, and every conversation write after it failed, so a
      // hosted chat could not answer at all.
      null,
      input,
      // Still traceable back to whoever actually sent it, in the column
      // that means a visitor. The policy adds the per-run cost cap and
      // stamps the run with its channel for the spend cap.
      withChannelPolicy(policy, {
        conversationId: conversation.id,
        endUserId: endUser.id,
        // The files the message came with, by reference (attached-files.ts).
        ...(sent.parts.length ? { attachments: sent.parts } : {}),
        metadata: {
          // Where the run came from, for the run page's "Started from".
          source: 'web_chat',
          // Whether this product lets visitor conversations feed shared
          // memory; the runtime's auto-save policy reads it off the run.
          visitorMemory: hostedChatConfigFrom(gateway.configuration).visitorMemory,
          // What this visitor set for themselves (a travel time, a
          // buffer), told to the agent on every run (visitor-settings-note.ts).
          ...(visitorSettings.length ? { visitorSettings } : {}),
          // The visitor watches the reply arrive, so the answer is written
          // by a call without tools and streams word by word; see
          // agents/final-answer.ts and stream() below.
          composeFinalAnswer: true,
        },
        // Runs in the gateway's scope: the surface serves its agent only
        // while the gateway's own visibility covers it, on every message.
        principal: gatewayPrincipal(gateway),
      }),
    );
    // The files go with the conversation that read them: retention and the
    // visitor's own erasure find them there.
    await this.attachments?.fileUnder(gateway.organizationId, sent.fileIds, conversation.id, run.id);

    return {
      success: true,
      data: { runId: run.id, conversationId: conversation.id },
    };
  }

  /**
   * The reply to one of the visitor's messages, as it is written.
   *
   * Resumable: a visitor whose connection drops mid-answer reconnects
   * naming the last frame they had, by the `Last-Event-ID` their browser
   * sends or by `?after=`, and gets the reply text from there on, then the
   * live stream. With no position (the first look, or the page opened again
   * while the reply is still being written) the reply comes from its start.
   * How, and what a visitor can never see on it: visitor-reply-stream.ts.
   *
   * Who may watch is the visitor who sent the message: the same cookie,
   * the same sign-in gate, the run theirs and this surface's. This route
   * only ever reads, so it never makes a visitor: a request with no cookie,
   * or one we do not know, is refused the way a stranger is (401 where the
   * surface requires sign-in, 404 otherwise), and no row is written.
   *
   * Each visitor, and each address, may open only so many streams a minute
   * and an hour (GatewayRateLimitService.checkVisitorStream). Over that it
   * is 429 with Retry-After; the page's EventSource, which can read neither,
   * gets an `event: retry` frame with the wait instead and waits that long
   * (refuseVisitorStream).
   */
  @Get(':slug/stream')
  @ApiOperation({ summary: 'Stream an in-flight reply, resumable from the last frame seen' })
  async stream(
    @Param('slug') slug: string,
    @Query('runId') runId: string,
    @Req() req: Request,
    @Res() res: Response,
    @Query('after') after?: string,
  ) {
    if (!runId) throw new BadRequestException('runId is required');
    const resumeFrom = visitorResumeOf(req.headers?.['last-event-id'], after);
    if (resumeFrom === 'invalid') throw new BadRequestException('after must be the id of a frame this stream sent');

    const gateway = await this.hostedChat.findBySlug(slug);
    const endUser = await this.hostedChat.findEndUser(gateway, this.sessionFrom(req));

    // Counted before anything else is looked at: a caller with no cookie
    // still has an address.
    const own = await this.gatewayRateLimit.checkVisitorStream(gateway, {
      endUserId: endUser?.id ?? null,
      clientHash: HostedChatService.hashClient(this.clientIp(req)),
    });
    if (own.limited) {
      // A 429 for most callers; the page's EventSource gets the wait as a
      // frame it can read (visitor-reply-stream.ts).
      refuseVisitorStream(req, res, own);
      return undefined;
    }

    if (!endUser) {
      // Exactly what a visitor we have never seen gets: the sign-in gate
      // first, then nothing of theirs to show.
      await this.requireVisitor(gateway, { authProvider: null } as EndUser);
      throw new HttpException('Not found', HttpStatus.NOT_FOUND);
    }
    await this.requireVisitor(gateway, endUser);

    // A run id is a UUID, but it is still a caller-supplied identifier
    // on a public endpoint, so confirm it belongs to this visitor rather
    // than trusting it.
    const owned = await this.hostedChat.runBelongsToEndUser(runId, endUser);
    if (!owned) throw new HttpException('Not found', HttpStatus.NOT_FOUND);

    // Ownership is necessary but not sufficient: scope the run to this
    // gateway's organization and agent before exposing any of its events.
    const run = await this.agentRuntimeService.getRun(
      runId,
      gateway.organizationId,
      gateway.agentId,
    );
    await streamVisitorReply({ req, res, runtime: this.agentRuntimeService, run, resumeFrom });
    return undefined;
  }

  @Get(':slug/conversations/:conversationId/messages')
  @ApiOperation({ summary: 'Replay a conversation for this visitor' })
  async messages(
    @Param('slug') slug: string,
    @Param('conversationId') conversationId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const gateway = await this.hostedChat.findBySlug(slug);
    const { endUser, issuedSessionKey } = await this.hostedChat.resolveEndUser(
      gateway,
      this.sessionFrom(req),
      this.clientIp(req),
    );
    this.setSessionCookie(res, issuedSessionKey);
    await this.requireVisitor(gateway, endUser);

    const conversation = await this.hostedChat.findConversation(endUser, conversationId);
    const messages = await this.hostedChat.listMessages(conversation);
    // A reply still being written: the page opens its stream (from the
    // start, replies only) and shows it arriving, instead of the visitor's
    // turn sitting there unanswered until they send another.
    const openRunId = await this.hostedChat.openRunOf(conversation);

    const config = hostedChatConfigFrom(gateway.configuration);
    return {
      success: true,
      data: {
        conversationId: conversation.id,
        title: conversation.title,
        aiDisclosure: config.aiDisclosure,
        messages,
        openRunId,
      },
    };
  }
}
