import { BadRequestException, NotFoundException } from '@nestjs/common';

import { HostedChatService } from '../hosted-chat.service';
import { Gateway, GatewayStatus, GatewayType } from '../../../../entities/gateway.entity';
import { AgentRunStatus } from '../../../../entities/agent-run.entity';
import type { EndUser } from '../../../../entities/end-user.entity';
import { openHandoff } from '../template-handoff';
import { snapshotEnv } from '../../../../test/env';

/**
 * What a web chat shows besides the conversation, as the hosted chat
 * service reads it off the channel that owns the surface: a visitor's own
 * settings (kept on their row, so they hold across visits and messages), a
 * recorded run of this agent only, and the setup only when switched on.
 */
const TRAVEL = { key: 'travelMinutes', label: 'Travel time from the airport', unit: 'minutes', min: 0, max: 240, default: 30 };
const RUN_ID = '0b6b8c58-7d8a-4f0e-9a4f-3f2b1d9c1e11';

function surface(): Gateway {
  const gw = new Gateway();
  gw.id = 'gw-1';
  gw.type = GatewayType.HOSTED_CHAT;
  gw.status = GatewayStatus.ACTIVE;
  gw.organizationId = 'org-1';
  gw.agentId = 'agent-1';
  gw.configuration = { hostedChat: { slug: 'ask-me-first', appName: 'Ask me first' } };
  return gw;
}

describe('HostedChatService: web chat extras', () => {
  let endUsers: Map<string, any>;
  let endUserRepository: any;
  let runRepository: any;
  let toolRepository: any;
  let providerRepository: any;
  let channel: any;
  let service: HostedChatService;

  beforeEach(() => {
    endUsers = new Map([['eu-1', { id: 'eu-1', settings: null }]]);
    endUserRepository = {
      update: jest.fn(async ({ id }: { id: string }, patch: any) => Object.assign(endUsers.get(id), patch)),
    };
    toolRepository = { find: jest.fn(async () => [{ id: 't-1', name: 'check_arrival_time', executionMethod: 'custom', code: 'return 1', parameters: {} }]) };
    providerRepository = { findOne: jest.fn(async () => ({ id: 'p-1', name: 'almyty starter' })) };
    runRepository = {
      findOne: jest.fn(async () => null),
      manager: { getRepository: (entity: any) => (entity.name === 'Tool' ? toolRepository : providerRepository) },
    };
    channel = {
      id: 'ch-1',
      type: 'web',
      configuration: { visitorSettings: [TRAVEL], recordedRunId: RUN_ID, showSetup: true },
      visitorRules: null,
      agent: {
        id: 'agent-1',
        organizationId: 'org-1',
        name: 'Ask me first',
        mode: 'autonomous',
        instructions: 'Use the tool.',
        toolIds: ['t-1'],
        modelConfig: { providerId: 'p-1', model: 'claude-haiku-5-5' },
        visitorRules: { limits: { perUserRateLimit: 20, perIpRateLimit: 60, costCapCents: 5 } },
      },
    };
    const channelLink = { channelFor: jest.fn(async () => channel) };
    service = new HostedChatService(
      {} as any,
      endUserRepository,
      {} as any,
      {} as any,
      runRepository,
      undefined,
      undefined,
      channelLink as any,
    );
  });

  it('tells the page which extras the surface has', async () => {
    const branding = await service.publicBranding(surface());
    expect(branding).toMatchObject({ hasRecordedRun: true, showSetup: true, hasVisitorSettings: true });
    channel.configuration = {};
    expect(await service.publicBranding(surface())).toMatchObject({ hasRecordedRun: false, showSetup: false, hasVisitorSettings: false });
  });

  it("saves a visitor's setting on their own row and hands it to the next run", async () => {
    const visitor = endUsers.get('eu-1') as EndUser;
    expect((await service.visitorSettings(surface(), visitor)).values).toEqual({ travelMinutes: 30 });

    const saved = await service.saveVisitorSettings(surface(), visitor, { travelMinutes: 60 });
    expect(saved.values).toEqual({ travelMinutes: 60 });
    expect(endUserRepository.update).toHaveBeenCalledWith({ id: 'eu-1' }, { settings: { travelMinutes: 60 } });

    // Reopening the page reads the same visitor row: the setting holds.
    const reopened = { ...endUsers.get('eu-1') } as EndUser;
    expect((await service.visitorSettings(surface(), reopened)).values).toEqual({ travelMinutes: 60 });
    expect(await service.settingsForRun(surface(), reopened)).toEqual([
      { key: 'travelMinutes', label: TRAVEL.label, unit: 'minutes', value: 60, source: 'saved' },
    ]);
  });

  it('keeps settings per visitor: one visitor saving leaves another on the default', async () => {
    endUsers.set('eu-2', { id: 'eu-2', settings: null });
    await service.saveVisitorSettings(surface(), endUsers.get('eu-1'), { travelMinutes: 60 });
    expect((await service.visitorSettings(surface(), endUsers.get('eu-2'))).values).toEqual({ travelMinutes: 30 });
  });

  it('refuses a value out of range or a setting the chat does not offer, and saves nothing', async () => {
    await expect(service.saveVisitorSettings(surface(), endUsers.get('eu-1'), { travelMinutes: 999 })).rejects.toThrow(BadRequestException);
    await expect(service.saveVisitorSettings(surface(), endUsers.get('eu-1'), { costCapCents: 1 })).rejects.toThrow(BadRequestException);
    expect(endUserRepository.update).not.toHaveBeenCalled();
    channel.configuration = {};
    await expect(service.saveVisitorSettings(surface(), endUsers.get('eu-1'), { travelMinutes: 60 })).rejects.toThrow(NotFoundException);
  });

  it("reads the recorded run only from this surface's agent and organization", async () => {
    runRepository.findOne.mockResolvedValue({
      id: RUN_ID,
      status: AgentRunStatus.COMPLETED,
      input: { message: 'Landing 09:20, meeting 10:00' },
      output: 'You make it.',
      createdAt: new Date('2026-12-28T13:02:00Z'),
      steps: [],
    });
    const view = await service.recordedRun(surface());
    expect(runRepository.findOne).toHaveBeenCalledWith({ where: { id: RUN_ID, agentId: 'agent-1', organizationId: 'org-1' } });
    expect(view).toMatchObject({ status: 'completed', input: 'Landing 09:20, meeting 10:00', answer: 'You make it.' });

    runRepository.findOne.mockResolvedValue(null);
    expect(await service.recordedRun(surface())).toBeNull();
  });

  it('shows the setup only when the channel says so, with the tool code and limits', async () => {
    const setup = await service.setupOf(surface());
    expect(setup.tools).toEqual([expect.objectContaining({ name: 'check_arrival_time', kind: 'JavaScript', code: 'return 1' })]);
    expect(setup.model).toEqual({ connection: 'almyty starter', model: 'claude-haiku-5-5' });
    expect(setup.limits).toMatchObject({ messagesPerHourPerVisitor: 20, messagesPerHourPerAddress: 60, costCapPerRunCents: 5 });
    channel.configuration = { showSetup: false };
    await expect(service.setupOf(surface())).rejects.toThrow(NotFoundException);
  });

  it("hands out a sealed token of the visitor's settings for an agent made from a template, and nothing otherwise", async () => {
    const restore = snapshotEnv('JWT_SECRET', 'FRONTEND_URL');
    process.env.JWT_SECRET = 'extras-test-secret';
    process.env.FRONTEND_URL = 'https://app.example/';
    try {
      const visitor = endUsers.get('eu-1') as EndUser;
      expect(await service.handoffFor(surface(), visitor)).toBeNull();

      channel.agent.metadata = { templateId: 'ask-me-first' };
      await service.saveVisitorSettings(surface(), visitor, { travelMinutes: 60 });
      const handoff = await service.handoffFor(surface(), visitor);
      expect(handoff).toMatchObject({ templateId: 'ask-me-first' });
      expect(openHandoff(handoff!.token)).toEqual({ templateId: 'ask-me-first', settings: { travelMinutes: 60 } });
      // The sign-up link on the dashboard carries the template and the token.
      expect(handoff!.signUpUrl).toBe(
        `https://app.example/auth/register?template=ask-me-first&handoff=${encodeURIComponent(handoff!.token)}`,
      );

      delete process.env.FRONTEND_URL;
      expect((await service.handoffFor(surface(), visitor))!.signUpUrl).toBeNull();

      channel.agent.metadata = { templateId: 'not-a-template' };
      expect(await service.handoffFor(surface(), visitor)).toBeNull();
    } finally {
      restore();
    }
  });
});