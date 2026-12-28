import { snapshotEnv } from '../../../test/env';
import {
  DEFAULT_POSTHOG_HOST,
  FIRST_RUN_SUCCEEDED_EVENT,
  ProductAnalyticsService,
  SIGNUP_COMPLETED_EVENT,
} from '../product-analytics.service';

/**
 * The once-only claim is a conditional UPDATE. This fake applies the same
 * rule Postgres does: an UPDATE whose WHERE no longer matches affects no
 * rows, and two UPDATEs on one row run one after the other. Criteria are
 * the TypeORM FindOperators the service passes (IsNull / Not(IsNull)).
 */
function matches(row: Record<string, any>, criteria: Record<string, any>): boolean {
  return Object.entries(criteria).every(([key, want]) => {
    const value = row[key] ?? null;
    if (want && typeof want === 'object' && '_type' in want) {
      if (want._type === 'isNull') return value === null;
      if (want._type === 'not') {
        const inner = want._value;
        if (inner && typeof inner === 'object' && inner._type === 'isNull') return value !== null;
        return value !== inner;
      }
      throw new Error(`fake repo: unsupported operator ${want._type}`);
    }
    return value === want;
  });
}

function fakeRepo(rows: Record<string, any>[]) {
  return {
    rows,
    update: jest.fn(async (criteria: Record<string, any>, patch: Record<string, any>) => {
      // Yield first, so concurrent callers really interleave.
      await Promise.resolve();
      let affected = 0;
      for (const row of rows) {
        if (matches(row, criteria)) {
          Object.assign(row, patch);
          affected++;
        }
      }
      return { affected };
    }),
    findOne: jest.fn(async ({ where }: { where: Record<string, any> }) => rows.find((r) => matches(r, where)) ?? null),
  };
}

const USER_ID = 'user-1';
const ORG_ID = 'org-1';

function setup(overrides: { user?: Record<string, any>; agent?: Record<string, any> } = {}) {
  const user = {
    id: USER_ID,
    email: 'dana@example.com',
    firstName: 'Dana',
    lastName: 'Lind',
    verifiedAt: new Date('2026-11-26T10:00:00Z'),
    signupAttribution: { utm_source: 'almyty.com', utm_campaign: 'launch', cta: 'hero' },
    signupEventAt: null,
    firstRunEventAt: null,
    ...overrides.user,
  };
  const agent = {
    id: 'agent-1',
    organizationId: ORG_ID,
    isTemporary: false,
    metadata: null,
    createdBy: USER_ID,
    mode: 'autonomous',
    ...overrides.agent,
  };
  const users = fakeRepo([user]);
  const agents = fakeRepo([agent]);
  const organizations = fakeRepo([{ id: ORG_ID, plan: 'pro', name: 'Lind Labs' }]);
  const memberships = {
    findOne: jest.fn(async () => ({ userId: USER_ID, organizationId: ORG_ID, organization: { id: ORG_ID, plan: 'pro', name: 'Lind Labs' } })),
  };
  const service = new ProductAnalyticsService(users as any, agents as any, organizations as any, memberships as any);
  return { service, users, agents, user, agent };
}

function sentEvents(fetchMock: jest.Mock): Array<{ url: string; body: any }> {
  return fetchMock.mock.calls.map(([url, init]) => ({ url, body: JSON.parse(init.body) }));
}

describe('ProductAnalyticsService', () => {
  let restore: () => void;
  let fetchMock: jest.Mock;
  const realFetch = global.fetch;

  beforeEach(() => {
    restore = snapshotEnv('POSTHOG_API_KEY', 'POSTHOG_HOST', 'POSTHOG_ENVIRONMENT');
    process.env.POSTHOG_API_KEY = 'phc_test';
    delete process.env.POSTHOG_HOST;
    process.env.POSTHOG_ENVIRONMENT = 'staging';
    fetchMock = jest.fn(async () => ({ ok: true, status: 200 }));
    global.fetch = fetchMock as any;
  });

  afterEach(() => {
    restore();
    global.fetch = realFetch;
  });

  describe('signup_completed', () => {
    it('sends one event for a verified account, keyed by the user id, with no email, name or free text', async () => {
      const { service } = setup();
      await service.signupCompleted(USER_ID);

      const events = sentEvents(fetchMock);
      expect(events).toHaveLength(1);
      expect(events[0].url).toBe(`${DEFAULT_POSTHOG_HOST}/capture/`);
      expect(events[0].body).toEqual({
        api_key: 'phc_test',
        event: SIGNUP_COMPLETED_EVENT,
        distinct_id: USER_ID,
        timestamp: expect.any(String),
        properties: {
          organization_id: ORG_ID,
          plan: 'pro',
          signup_method: 'email',
          utm_source: 'almyty.com',
          utm_campaign: 'launch',
          cta: 'hero',
          environment: 'staging',
          $lib: 'almyty-backend',
        },
      });
      const raw = JSON.stringify(events[0].body);
      for (const pii of ['dana@example.com', 'Dana', 'Lind']) expect(raw).not.toContain(pii);
    });

    it('sends it once, even when called twice at the same moment and again later', async () => {
      const { service, user } = setup();
      await Promise.all([service.signupCompleted(USER_ID), service.signupCompleted(USER_ID)]);
      await service.signupCompleted(USER_ID);

      expect(sentEvents(fetchMock)).toHaveLength(1);
      expect(user.signupEventAt).toBeInstanceOf(Date);
    });

    it('sends nothing for an account whose email is not verified, and leaves it unclaimed', async () => {
      const { service, user } = setup({ user: { verifiedAt: null } });
      await service.signupCompleted(USER_ID);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(user.signupEventAt).toBeNull();

      // Verifying later still counts.
      user.verifiedAt = new Date();
      await service.signupCompleted(USER_ID);
      expect(sentEvents(fetchMock).map((e) => e.body.event)).toEqual([SIGNUP_COMPLETED_EVENT]);
    });

    it('drops stored attribution keys that are not on the whitelist on the way out', async () => {
      const { service } = setup({ user: { signupAttribution: { utm_source: 'x', email: 'a@b.c', utm_term: 'free text' } } });
      await service.signupCompleted(USER_ID);
      const props = sentEvents(fetchMock)[0].body.properties;
      expect(props.utm_source).toBe('x');
      expect(props).not.toHaveProperty('email');
      expect(props).not.toHaveProperty('utm_term');
    });
  });

  describe('first_run_succeeded', () => {
    it('sends one event for the first completed run of an own agent, for the user who started it', async () => {
      const { service } = setup({ agent: { mode: 'workflow' } });
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });

      const events = sentEvents(fetchMock);
      expect(events).toHaveLength(1);
      expect(events[0].body).toMatchObject({
        event: FIRST_RUN_SUCCEEDED_EVENT,
        distinct_id: USER_ID,
        properties: {
          organization_id: ORG_ID,
          plan: 'pro',
          agent_mode: 'workflow',
          utm_source: 'almyty.com',
          utm_campaign: 'launch',
          cta: 'hero',
        },
      });
    });

    it('fires for a run on the starter model, and says so (docs/models.md, "Starter model")', async () => {
      const { service, agents } = setup({
        agent: { models: { strategy: 'single', roles: [{ key: 'main', purpose: 'main', kind: 'model', providerId: 'starter-1', model: 'claude-haiku-5-5' }] } },
      });
      (agents as any).manager = { query: jest.fn(async () => [{ id: 'starter-1', starter: true }]) };
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });

      const events = sentEvents(fetchMock);
      expect(events).toHaveLength(1);
      expect(events[0].body).toMatchObject({ event: FIRST_RUN_SUCCEEDED_EVENT, distinct_id: USER_ID, properties: { starter_model: true } });
    });

    it('a run on a connection of the organization\'s own is not counted as the starter model', async () => {
      const { service, agents } = setup({
        agent: { models: { strategy: 'single', roles: [{ key: 'main', purpose: 'main', kind: 'model', providerId: 'own-1', model: 'gpt-5' }] } },
      });
      (agents as any).manager = { query: jest.fn(async () => [{ id: 'starter-1', starter: true }, { id: 'own-1', starter: false }]) };
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });
      expect(sentEvents(fetchMock)[0].body.properties.starter_model).toBe(false);
    });
    it('names the example an agent was made from (a "Build this" link), and only a catalog id', async () => {
      const { service } = setup({ agent: { metadata: { templateId: 'ask-me-first' } } });
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });
      expect(sentEvents(fetchMock)[0].body.properties.agent_template).toBe('ask-me-first');
    });

    it('leaves agent_template out for an agent not made from the catalog', async () => {
      const { service } = setup({ agent: { metadata: { templateId: 'made-up' } } });
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });
      expect(sentEvents(fetchMock)[0].body.properties).not.toHaveProperty('agent_template');
    });


    it('sends it once across concurrent and later runs', async () => {
      const { service } = setup();
      await Promise.all([
        service.runSucceeded({ agentId: 'agent-1', userId: USER_ID }),
        service.runSucceeded({ agentId: 'agent-1', userId: USER_ID }),
        service.runSucceeded({ agentId: 'agent-1', userId: null }),
      ]);
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });
      expect(sentEvents(fetchMock)).toHaveLength(1);
    });

    it('counts a run nobody started (schedule, webhook, visitor) for the agent builder', async () => {
      const { service } = setup();
      await service.runSucceeded({ agentId: 'agent-1', userId: null });
      expect(sentEvents(fetchMock)[0].body.distinct_id).toBe(USER_ID);
    });

    it.each([
      ['a sample agent', { metadata: { sampleWorkspace: true } }],
      ['a temporary sub-agent copy', { isTemporary: true }],
    ])('sends nothing for %s and leaves the user unclaimed', async (_label, agent) => {
      const { service, user } = setup({ agent });
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(user.firstRunEventAt).toBeNull();
    });
  });

  describe('without POSTHOG_API_KEY', () => {
    it('claims both milestones on the user row and sends nothing', async () => {
      delete process.env.POSTHOG_API_KEY;
      const { service, user } = setup();
      await service.signupCompleted(USER_ID);
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });

      expect(service.isEnabled()).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(user.signupEventAt).toBeInstanceOf(Date);
      expect(user.firstRunEventAt).toBeInstanceOf(Date);
    });

    it('never sends a milestone reached without a key once a key is set', async () => {
      delete process.env.POSTHOG_API_KEY;
      const { service, user } = setup();
      await service.signupCompleted(USER_ID);
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });

      process.env.POSTHOG_API_KEY = 'phc_test';
      await service.signupCompleted(USER_ID);
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(user.signupEventAt).toBeInstanceOf(Date);
      expect(user.firstRunEventAt).toBeInstanceOf(Date);
    });

    it('still claims nothing for an unverified account or a sample agent', async () => {
      delete process.env.POSTHOG_API_KEY;
      const { service, user } = setup({ user: { verifiedAt: null }, agent: { metadata: { sampleWorkspace: true } } });
      await service.signupCompleted(USER_ID);
      await service.runSucceeded({ agentId: 'agent-1', userId: USER_ID });

      expect(user.signupEventAt).toBeNull();
      expect(user.firstRunEventAt).toBeNull();
    });
  });

  it('never throws when PostHog fails or the database does', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    const { service, users } = setup();
    await expect(service.signupCompleted(USER_ID)).resolves.toBeUndefined();

    users.update.mockRejectedValue(new Error('db down'));
    await expect(service.runSucceeded({ agentId: 'agent-1', userId: USER_ID })).resolves.toBeUndefined();
  });

  it('honours POSTHOG_HOST', async () => {
    process.env.POSTHOG_HOST = 'https://ph.example.com/';
    const { service } = setup();
    await service.signupCompleted(USER_ID);
    expect(sentEvents(fetchMock)[0].url).toBe('https://ph.example.com/capture/');
  });
});
