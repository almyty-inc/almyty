import { ChannelType, VisitorAuthMode } from '../../../entities/agent-channel.entity';
import { GatewayType } from '../../../entities/gateway.entity';
import {
  GATEWAY_TYPE_FOR_CHANNEL,
  REQUIRED_CREDENTIALS,
  channelAddresses,
  channelTypeForGatewayType,
  checkPublish,
  endpointFor,
  gatewayConfigurationFor,
  gatewayNameFor,
  missingCredentials,
  rateLimitFor,
  servesOverGateway,
} from '../channel-publish';

const slackCreds = { bot_token: 'xoxb-1', signing_secret: 's3cret' };
const autonomous = { mode: 'autonomous', visibility: 'org' };

describe('GATEWAY_TYPE_FOR_CHANNEL', () => {
  it('maps every channel type, so none is silently unpublishable', () => {
    for (const type of Object.values(ChannelType)) expect(GATEWAY_TYPE_FOR_CHANNEL).toHaveProperty(type);
  });

  it('serves the web chat as a hosted chat, the widget as a chat widget, and A2A as A2A', () => {
    expect(GATEWAY_TYPE_FOR_CHANNEL[ChannelType.WEB]).toBe(GatewayType.HOSTED_CHAT);
    expect(GATEWAY_TYPE_FOR_CHANNEL[ChannelType.WIDGET]).toBe(GatewayType.CHAT_WIDGET);
    expect(GATEWAY_TYPE_FOR_CHANNEL[ChannelType.A2A]).toBe(GatewayType.A2A);
  });

  it('has nothing to stand up for the desktop app, which opens the web chat', () => {
    expect(servesOverGateway(ChannelType.DESKTOP)).toBe(false);
  });

  it('serves a terminal app over its own hosted chat, while a hosted chat still maps back to the web chat', () => {
    expect(GATEWAY_TYPE_FOR_CHANNEL[ChannelType.TUI]).toBe(GatewayType.HOSTED_CHAT);
    expect(servesOverGateway(ChannelType.TUI)).toBe(true);
    expect(channelTypeForGatewayType(GatewayType.HOSTED_CHAT)).toBe(ChannelType.WEB);
  });

  it('serves every messaging platform over a gateway, and maps back', () => {
    for (const type of [ChannelType.SLACK, ChannelType.DISCORD, ChannelType.TELEGRAM, ChannelType.WHATSAPP, ChannelType.EMAIL, ChannelType.IRC]) {
      expect(servesOverGateway(type)).toBe(true);
      expect(channelTypeForGatewayType(GATEWAY_TYPE_FOR_CHANNEL[type]!)).toBe(type);
    }
    expect(channelTypeForGatewayType(GatewayType.MCP)).toBeNull();
  });
});

describe('REQUIRED_CREDENTIALS', () => {
  it('names a requirement for every channel type', () => {
    for (const type of Object.values(ChannelType)) expect(REQUIRED_CREDENTIALS).toHaveProperty(type);
  });

  it('asks nothing of the channels we host ourselves', () => {
    for (const type of [ChannelType.WEB, ChannelType.WIDGET, ChannelType.A2A, ChannelType.TUI]) {
      expect(REQUIRED_CREDENTIALS[type]).toEqual([]);
    }
  });

  it('matches what the Slack adapter actually reads', () => {
    expect(REQUIRED_CREDENTIALS[ChannelType.SLACK]).toEqual(['bot_token', 'signing_secret']);
  });
});

describe('missingCredentials', () => {
  it('lists what is absent, treating a blank string as missing', () => {
    expect(missingCredentials(ChannelType.SLACK, { bot_token: 'xoxb-1' })).toEqual(['signing_secret']);
    expect(missingCredentials(ChannelType.TELEGRAM, { bot_token: '   ' })).toEqual(['bot_token']);
    expect(missingCredentials(ChannelType.SLACK, null)).toEqual(['bot_token', 'signing_secret']);
    expect(missingCredentials(ChannelType.SLACK, slackCreds)).toEqual([]);
  });

  it('counts a key the channel credential holds as present', () => {
    expect(missingCredentials(ChannelType.SLACK, { credentialId: 'c-1', credentialKeys: ['bot_token', 'signing_secret'] })).toEqual([]);
  });

  it('takes the Slack app client id and secret in place of a bot token, for Add to Slack only', () => {
    expect(missingCredentials(ChannelType.SLACK, { client_id: '123.456', signing_secret: 's', credentialKeys: ['client_secret'] })).toEqual([]);
    expect(missingCredentials(ChannelType.SLACK, { client_id: '123.456', signing_secret: 's' })).toEqual(['bot_token']);
    expect(missingCredentials(ChannelType.DISCORD, { client_id: '1', client_secret: 'x' })).toEqual(['bot_token']);
  });
});

describe('checkPublish', () => {
  it('lets a conversational agent go live', () => {
    expect(checkPublish(ChannelType.SLACK, autonomous).ok).toBe(true);
    expect(checkPublish(ChannelType.WIDGET, autonomous).ok).toBe(true);
    expect(checkPublish(ChannelType.A2A, autonomous).ok).toBe(true);
  });

  it('refuses a workflow agent, which the runtime rejects at the first message', () => {
    for (const type of [ChannelType.SLACK, ChannelType.A2A, ChannelType.WEB]) {
      expect(checkPublish(type, { mode: 'workflow' }).refusals.map((r) => r.code)).toEqual(['AGENT_NOT_CONVERSATIONAL']);
    }
  });

  it('refuses an agent private to its owner', () => {
    expect(checkPublish(ChannelType.WEB, { mode: 'autonomous', visibility: 'private' }).refusals.map((r) => r.code)).toEqual([
      'AGENT_PRIVATE',
    ]);
  });

  it('refuses a download, which has nothing to publish, without asking about the agent', () => {
    expect(checkPublish(ChannelType.DESKTOP, { mode: 'workflow' }).refusals.map((r) => r.code)).toEqual(['NOT_SERVED']);
  });

  it('serves a terminal app, and only for an agent that holds a conversation', () => {
    expect(checkPublish(ChannelType.TUI, { mode: 'autonomous' }).ok).toBe(true);
    expect(checkPublish(ChannelType.TUI, { mode: 'workflow' }).refusals.map((r) => r.code)).toEqual(['AGENT_NOT_CONVERSATIONAL']);
  });
});

describe('endpointFor and gatewayNameFor', () => {
  it('addresses a channel by its own id, so two channels never collide', () => {
    expect(endpointFor({ id: 'c-1' })).toBe('/channels/c-1');
    expect(endpointFor({ id: 'c-1' })).not.toBe(endpointFor({ id: 'c-2' }));
  });

  it('names the gateway after the agent and the channel, so two Slack channels are told apart', () => {
    expect(gatewayNameFor('Support agent', 'Slack for sales')).toBe('Support agent (Slack for sales)');
  });
});

describe('rateLimitFor', () => {
  it('carries the limits onto the gateway as per-visitor and per-address ceilings, never one shared bucket', () => {
    const limit = rateLimitFor({ perUserRateLimit: 120, perIpRateLimit: 60 });
    expect(limit).toEqual({ enabled: false, perVisitorPerHour: 120, perIpPerHour: 60 });
    expect(limit).not.toHaveProperty('requestsPerHour');
  });

  it('sets only the ceilings there are, and nothing without limits', () => {
    expect(rateLimitFor({ perUserRateLimit: 600 })).toEqual({ enabled: false, perVisitorPerHour: 600 });
    expect(rateLimitFor({})).toEqual({ enabled: false });
  });

  it('keeps a surface ceiling for messaging channels, and shares the widget and A2A per caller like the web chat', () => {
    const limits = { perUserRateLimit: 10, perIpRateLimit: 90 };
    expect(rateLimitFor(limits, ChannelType.SLACK)).toEqual({
      enabled: true,
      requestsPerHour: 90,
      requestsPerMinute: 2,
      perVisitorPerHour: 10,
      perIpPerHour: 90,
    });
    // A2A: per caller (credential, address) only, never a bucket the whole channel shares.
    expect(rateLimitFor(limits, ChannelType.A2A)).toEqual({ enabled: false, perVisitorPerHour: 10, perIpPerHour: 90 });
    expect(rateLimitFor({ perUserRateLimit: 120, perIpRateLimit: 120 }, ChannelType.A2A)).not.toHaveProperty('requestsPerMinute');
    expect(rateLimitFor(limits, ChannelType.WIDGET)).toEqual(rateLimitFor(limits, ChannelType.WEB));
  });
});

describe('gatewayConfigurationFor', () => {
  const channel = (over: any = {}) => ({ id: 'c-1', type: ChannelType.SLACK, slug: null, configuration: slackCreds, ...over });

  it('keeps the platform settings and records the channel and who may use it', () => {
    expect(gatewayConfigurationFor(channel(), VisitorAuthMode.PUBLIC_LINK)).toEqual({
      ...slackCreds,
      authMode: 'public_link',
      channelId: 'c-1',
      aiDisclosure: true,
    });
  });

  // The switch is on by default; a messaging channel prefixes the
  // branding's line (or the default one) to its first reply, and says
  // nothing only when the switch is off and the org may turn it off.
  it('gives a messaging channel the AI disclosure: the branding line, the default, or off', () => {
    expect(gatewayConfigurationFor(channel(), VisitorAuthMode.PUBLIC_LINK, 'An AI answers here.').aiDisclosure).toBe('An AI answers here.');
    expect(gatewayConfigurationFor(channel(), VisitorAuthMode.PUBLIC_LINK, '').aiDisclosure).toBe(true);
    expect(gatewayConfigurationFor(channel(), VisitorAuthMode.PUBLIC_LINK, false).aiDisclosure).toBe(false);
    // The stored switch itself never reaches the gateway as the line.
    expect(gatewayConfigurationFor(channel({ configuration: { ...slackCreds, aiDisclosure: false } }), VisitorAuthMode.PUBLIC_LINK, 'Line').aiDisclosure).toBe('Line');
    // The web chat and the widget read the switch from the channel, live.
    expect(gatewayConfigurationFor(channel({ type: ChannelType.WEB, slug: 'acme', configuration: {} }), VisitorAuthMode.PUBLIC_LINK, false)).not.toHaveProperty('aiDisclosure');
  });

  it('keeps branding and download-only settings off the gateway', () => {
    const config = gatewayConfigurationFor(
      channel({ configuration: { ...slackCreds, branding: { appName: 'stale' }, capabilities: { shell: true }, bundleId: 'x.y' } }),
      VisitorAuthMode.PUBLIC_LINK,
    );
    expect(config.branding).toBeUndefined();
    expect(config.capabilities).toBeUndefined();
    expect(config.bundleId).toBeUndefined();
  });

  it('gives the web chat the address block it is looked up by, and nothing else one', () => {
    const web = gatewayConfigurationFor(channel({ type: ChannelType.WEB, slug: 'acme-support', configuration: {} }), VisitorAuthMode.EMAIL_OTP);
    expect(web.hostedChat).toEqual({ slug: 'acme-support', authMode: 'email_otp' });
    expect(gatewayConfigurationFor(channel(), VisitorAuthMode.PUBLIC_LINK).hostedChat).toBeUndefined();
  });
});

describe('channelAddresses', () => {
  const staging = { HOSTED_CHAT_BASE_DOMAIN: 'staging.almyty.app' };

  it("gives a web chat the address this deployment serves it on, as the channel page shows it", () => {
    expect(channelAddresses({ type: ChannelType.WEB, slug: 'second-look-chat' }, null, staging)).toEqual({
      publicUrl: 'https://second-look-chat.staging.almyty.app',
      customDomainUrl: null,
    });
  });

  it('adds its verified custom domain', () => {
    expect(channelAddresses({ type: ChannelType.WEB, slug: 'acme' }, 'chat.acme.example', staging).customDomainUrl).toBe('https://chat.acme.example');
  });

  it('has no address for a channel without a page of its own', () => {
    expect(channelAddresses({ type: ChannelType.DESKTOP, slug: 'second-look' }, null, staging)).toEqual({ publicUrl: null, customDomainUrl: null });
    expect(channelAddresses({ type: ChannelType.WEB, slug: null }, null, staging).publicUrl).toBeNull();
  });
});
