import {
  HEARTBEAT_FORGET_MS,
  HEARTBEAT_FRESH_MS,
  WORKER_HEARTBEAT_KEY,
  WorkerHeartbeat,
  collectHeartbeat,
  fleetReadiness,
  readHeartbeats,
} from '../build-worker-heartbeat';
import { AppBuildsService } from '../app-builds.service';
import { AppBuildProcessor } from '../app-build.processor';
import { DESKTOP_UNAVAILABLE, ToolchainRunner } from '../build-toolchain';

/**
 * Capabilities from the workers that will run the build.
 *
 * With builds on a dedicated worker the API answered "yes" for every
 * target from what the worker image was supposed to carry, whether or not
 * a worker was running. These cover the heartbeat each worker publishes
 * and the answer the API derives from it.
 */

const NOW = 1_800_000_000_000;

function beat(overrides: Partial<WorkerHeartbeat> = {}): WorkerHeartbeat {
  return {
    worker: 'app-builder-1',
    at: NOW - 5_000,
    image: null,
    targets: {
      tui: { ready: true, reason: null },
      desktop: { ready: true, reason: null },
    },
    signing: { apple: { ready: true, reason: null }, authenticode: { ready: true, reason: null } },
    ...overrides,
  };
}

describe('collectHeartbeat', () => {
  it('reports each target and signing kind as this host checks it', async () => {
    const runner: ToolchainRunner = {
      available: jest.fn(async (tool: string) => tool === 'rcodesign'),
      run: jest.fn(),
    };
    const result = await collectHeartbeat(runner, { now: NOW, worker: 'w-1', env: { APP_BUILDER_IMAGE: 'almyty/app-builder:staging' } });

    expect(result).toMatchObject({ worker: 'w-1', at: NOW, image: 'almyty/app-builder:staging' });
    expect(result.targets.tui).toMatchObject({ ready: false });
    expect(result.signing.apple).toEqual({ ready: true, reason: null });
    expect(result.signing.authenticode?.ready).toBe(false);
    expect(Object.keys(result.targets).sort()).toEqual(['desktop', 'tui']);
  });
});

describe('readHeartbeats', () => {
  it('trusts a recent record and ignores a stale one', () => {
    const { fresh } = readHeartbeats(
      {
        a: JSON.stringify(beat({ worker: 'a' })),
        b: JSON.stringify(beat({ worker: 'b', at: NOW - HEARTBEAT_FRESH_MS - 1 })),
      },
      NOW,
    );
    expect(fresh.map((w) => w.worker)).toEqual(['a']);
  });

  it('forgets fields of workers long gone, and garbage', () => {
    const { fresh, forgotten } = readHeartbeats(
      {
        dead: JSON.stringify(beat({ worker: 'dead', at: NOW - HEARTBEAT_FORGET_MS - 1 })),
        junk: 'not json',
      },
      NOW,
    );
    expect(fresh).toEqual([]);
    expect(forgotten.sort()).toEqual(['dead', 'junk']);
  });
});

describe('fleetReadiness', () => {
  it('refuses with a sentence for people when no worker is running', () => {
    const result = fleetReadiness([], 'desktop', ['apple']);
    expect(result.canBuild).toBe(false);
    expect(result.buildReason).toMatch(/no build machine is running/);
    expect(result.buildReason).not.toMatch(/APP_BUILD|env/);
    expect(result.detail).toMatch(/APP_BUILD_MODE=worker/);
    expect(result.signing).toEqual([{ kind: 'apple', ready: false, reason: expect.any(String) }]);
  });

  it('passes on what a worker said when none can build the target', () => {
    const unable = beat({
      targets: {
        tui: { ready: true, reason: null },
        desktop: { ready: false, reason: DESKTOP_UNAVAILABLE, detail: 'musl host' },
      },
    });
    const result = fleetReadiness([unable], 'desktop', []);
    expect(result).toMatchObject({ canBuild: false, buildReason: DESKTOP_UNAVAILABLE });
    expect(result.detail).toContain('musl host');
  });

  it('is ready when any worker can build, and signs where that worker can', () => {
    const noSigner = beat({ worker: 'x', signing: { apple: { ready: false, reason: 'no rcodesign' } } });
    const cannot = beat({ worker: 'y', targets: { desktop: { ready: false, reason: 'no' } } });
    const result = fleetReadiness([cannot, noSigner], 'desktop', ['apple', 'authenticode']);
    expect(result.canBuild).toBe(true);
    expect(result.buildReason).toBeNull();
    expect(result.signing).toEqual([
      { kind: 'apple', ready: false, reason: 'no rcodesign' },
      { kind: 'authenticode', ready: false, reason: null },
    ]);
  });
});

describe('AppBuildsService on a deployment whose builds run on a worker', () => {
  const orig = process.env.APP_BUILD_MODE;
  afterEach(() => {
    if (orig === undefined) delete process.env.APP_BUILD_MODE;
    else process.env.APP_BUILD_MODE = orig;
  });

  function serviceWith(hash: Record<string, string>) {
    const client = { hgetall: jest.fn(async () => hash), hdel: jest.fn(async () => 1) };
    const service = new AppBuildsService(
      {} as any,
      {} as any,
      { client, add: jest.fn() } as any,
      { canPresign: false, writable: async () => null } as any,
    );
    // The API pod's own tools must not matter.
    (service as any).toolchain = { available: jest.fn(async () => false), run: jest.fn() };
    return { service, client };
  }

  it('turns Build off when no worker has reported', async () => {
    process.env.APP_BUILD_MODE = 'off';
    const { service } = serviceWith({});
    const caps = await service.capabilities('desktop' as any);
    expect(caps.canBuild).toBe(false);
    expect(caps.buildReason).toMatch(/no build machine is running/);
  });

  it('answers from a live worker, not from this pod', async () => {
    process.env.APP_BUILD_MODE = 'off';
    const { service } = serviceWith({ w: JSON.stringify(beat({ at: Date.now() })) });
    const caps = await service.capabilities('desktop' as any);
    expect(caps.canBuild).toBe(true);
    expect(caps.signing.every((s) => s.ready)).toBe(true);
  });

  it('clears the fields of workers that are long gone', async () => {
    process.env.APP_BUILD_MODE = 'off';
    const { service, client } = serviceWith({ old: JSON.stringify(beat({ at: Date.now() - HEARTBEAT_FORGET_MS - 1 })) });
    await service.capabilities('desktop' as any);
    expect(client.hdel).toHaveBeenCalledWith(WORKER_HEARTBEAT_KEY, 'old');
  });

  it('refuses to queue a build no worker can run', async () => {
    process.env.APP_BUILD_MODE = 'off';
    const { service } = serviceWith({});
    (service as any).buildRepository = { count: jest.fn(async () => 0) };
    const error = await service
      .request('org-1', { id: 'c-1', agentId: 'a-1', type: 'desktop' as any, configuration: {} }, { platform: 'macos-arm64' }, 'u')
      .catch((e) => e);
    expect(error?.message).toMatch(/no build machine is running/);
  });
});

describe('AppBuildProcessor heartbeat', () => {
  it('publishes what this worker can do under its own name', async () => {
    const client = { hset: jest.fn(async () => 1), hdel: jest.fn(async () => 1) };
    const processor = new AppBuildProcessor({} as any, {} as any, { client } as any);
    (processor as any).toolchain = { available: jest.fn(async () => true), run: jest.fn() };

    await processor.publishHeartbeat();

    expect(client.hset).toHaveBeenCalledWith(WORKER_HEARTBEAT_KEY, expect.any(String), expect.any(String));
    const [, field, value] = (client.hset.mock.calls[0] as unknown) as [string, string, string];
    const record = JSON.parse(value);
    expect(record.worker).toBe(field);
    expect(record.targets.tui).toBeDefined();
    expect(record.targets.desktop).toBeDefined();
  });

  it('never throws when Redis is down', async () => {
    const client = { hset: jest.fn(async () => { throw new Error('ECONNREFUSED'); }) };
    const processor = new AppBuildProcessor({} as any, {} as any, { client } as any);
    (processor as any).toolchain = { available: jest.fn(async () => true), run: jest.fn() };
    await expect(processor.publishHeartbeat()).resolves.toBeUndefined();
  });
});
