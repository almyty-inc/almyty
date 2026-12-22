import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  BUNDLE_STUBS,
  PREFETCHED_BUN_RUNTIMES_ENV,
  appEntrySources,
  bunBuildScript,
  bunCacheProblem,
  bunCompileArgs,
  bunEnv,
  hasBunRuntime,
  prepareBunEnv,
  toolchainReadiness,
} from '../build-toolchain';
import { describeOutcome, platformsFor, MACOS_TERMINAL_UNSIGNED } from '../build-targets';
import { gatewayConfigurationFor, rateLimitFor, terminalChatSlug } from '../channel-publish';
import { checkChannel } from '../channel-rules';
import { publicApiUrl, terminalAppConfig } from '../app-build.processor';
import { AppBuildsService } from '../app-builds.service';
import { AgentChannelsController } from '../agent-channels.controller';
import { ChannelType, VisitorAuthMode } from '../../../entities/agent-channel.entity';
import { BuildStatus } from '../../../entities/app-build.entity';
import { StorageService, normalizePrefix, storageWriteError } from '../../files/storage.service';

const present = { available: async () => true, run: async () => ({ ok: true, output: '', error: null }) };

describe('terminal app build: bun runs on a read-only root filesystem', () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'tui-spec-'));
  });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  it('points every directory bun writes to somewhere writable, not $HOME/.bun', () => {
    const env = bunEnv({ cacheDir: '/tmp/c', home: '/tmp/h', tmp: '/tmp/t' });
    expect(env).toMatchObject({
      HOME: '/tmp/h',
      BUN_INSTALL: '/tmp/h/.bun',
      BUN_INSTALL_CACHE_DIR: '/tmp/c',
      TMPDIR: '/tmp/t',
      XDG_CACHE_HOME: '/tmp/h/.cache',
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    });
  });

  it('uses the runtimes the image prefetched when they hold the target, read-only as they are', async () => {
    const runtimes = join(scratch, 'runtimes');
    mkdirSync(runtimes);
    writeFileSync(join(runtimes, 'bun-darwin-arm64-v1.3.0'), '');
    expect(await hasBunRuntime(runtimes, 'bun-darwin-arm64')).toBe(true);
    expect(await hasBunRuntime(runtimes, 'bun-darwin-x64')).toBe(false);

    const work = join(scratch, 'work');
    const prepared = await prepareBunEnv('bun-darwin-arm64', work, { [PREFETCHED_BUN_RUNTIMES_ENV]: runtimes }, scratch);
    expect(prepared.prefetched).toBe(true);
    expect(prepared.env.BUN_INSTALL_CACHE_DIR).toBe(runtimes);
    expect(prepared.env.HOME).toBe(join(work, 'home'));
  });

  it('falls back to a shared scratch cache under the temp directory', async () => {
    const prepared = await prepareBunEnv('bun-darwin-x64', join(scratch, 'work'), {}, scratch);
    expect(prepared.prefetched).toBe(false);
    expect(prepared.cacheDir).toBe(join(scratch, 'almyty-bun-cache'));
  });

  it('reports an unwritable cache before a build is queued', async () => {
    const readOnly = join(scratch, 'ro');
    mkdirSync(readOnly);
    chmodSync(readOnly, 0o500);
    try {
      const problem = await bunCacheProblem(['bun-darwin-arm64'], {}, readOnly);
      expect(problem).toMatch(/nowhere to keep the runtimes/);
      const readiness = await toolchainReadiness('tui', present, { bunCache: async () => problem });
      expect(readiness).toEqual({ ready: false, missing: [], reason: problem });
    } finally {
      chmodSync(readOnly, 0o700);
    }
  });

  it('needs no writable cache when every runtime is prefetched', async () => {
    const runtimes = join(scratch, 'all');
    mkdirSync(runtimes);
    writeFileSync(join(runtimes, 'bun-linux-x64-v1.3.0'), '');
    expect(await bunCacheProblem(['bun-linux-x64'], { [PREFETCHED_BUN_RUNTIMES_ENV]: runtimes }, '/nonexistent/ro')).toBeNull();
  });
});

describe('terminal app build: what is compiled', () => {
  it('stubs react-devtools-core rather than leaving an import the binary dies on', () => {
    const script = bunBuildScript();
    expect(BUNDLE_STUBS).toContain('react-devtools-core');
    expect(script).toContain('react-devtools-core');
    expect(script).toContain("namespace: 'almyty-stub'");
    expect(script).not.toMatch(/external/);
  });

  it('never lets a .env where the binary is started configure it', () => {
    expect(bunBuildScript()).toContain('autoloadDotenv: false');
  });

  it('hands bun the script, the entry, the target and the output as separate arguments', () => {
    expect(bunCompileArgs('/w/build.mjs', '/w/entry.mjs', 'bun-darwin-arm64', '/w/app')).toEqual([
      '/w/build.mjs',
      '/w/entry.mjs',
      'bun-darwin-arm64',
      '/w/app',
    ]);
  });

  it('runs the baked configuration before the client, and bakes it as data', () => {
    const config = { apiUrl: 'https://api.example.com', name: `x"; process.exit(1); "` };
    const sources = appEntrySources(config, '/opt/almyty/chat-cli/dist/index.js');
    expect(sources.entry.indexOf('./app-config.mjs')).toBeLessThan(sources.entry.indexOf('chat-cli/dist/index.js'));
    const scope: any = {};
    new Function('globalThis', sources.config)(scope);
    expect(scope.__ALMYTY_APP__).toEqual(config);
  });

  it('bakes the agent, the API, the channel, its chat address and its branding', () => {
    const config = terminalAppConfig(
      {
        id: 'ch-1',
        agent: { id: 'ag-1', name: 'Support Bot', branding: { appName: 'Acme Help', primaryColor: '#123456' }, organization: { slug: 'acme' } },
      } as any,
      'https://api.staging.almyty.com',
      '1.2.0',
    );
    expect(config).toMatchObject({
      v: 1,
      apiUrl: 'https://api.staging.almyty.com',
      channelId: 'ch-1',
      chatSlug: 'app-ch-1',
      agent: { id: 'ag-1', name: 'Support Bot', ref: 'acme/support-bot' },
      branding: { appName: 'Acme Help', primaryColor: '#123456' },
      version: '1.2.0',
    });
  });

  it('reads the API address from BASE_URL and refuses to guess one', () => {
    expect(publicApiUrl({ BASE_URL: 'https://api.example.com/' })).toBe('https://api.example.com');
    expect(publicApiUrl({})).toBeNull();
  });
});

describe('terminal app platforms', () => {
  it('lists bare executables for a terminal app, never AppImage or zip', () => {
    const tui = platformsFor(ChannelType.TUI);
    expect(tui.find((p) => p.id === 'linux-x64')!.extension).toBe('');
    expect(tui.find((p) => p.id === 'macos-arm64')!.extension).toBe('');
    expect(tui.find((p) => p.id === 'windows-x64')!.extension).toBe('exe');
    expect(platformsFor(ChannelType.DESKTOP).find((p) => p.id === 'linux-x64')!.extension).toBe('AppImage');
  });

  it('tells a terminal app user how to run it on macOS, not to right-click it', () => {
    const mac = platformsFor(ChannelType.TUI).find((p) => p.id === 'macos-arm64')!;
    expect(mac.unsignedConsequence).toBe(MACOS_TERMINAL_UNSIGNED);
    expect(mac.unsignedConsequence).toMatch(/chmod \+x/);
    expect(mac.unsignedConsequence).toMatch(/xattr -d com\.apple\.quarantine/);
    expect(mac.unsignedConsequence).not.toMatch(/right-click/);
    expect(describeOutcome('macos-arm64', false, 'zip', ChannelType.TUI)).toEqual({
      artifact: 'macOS (Apple silicon) executable',
      caveat: MACOS_TERMINAL_UNSIGNED,
    });
  });
});

describe('terminal app: visitors reach the agent through the channel', () => {
  it('stands up a hosted chat on an address derived from the channel id', () => {
    expect(terminalChatSlug('3F1A-uuid')).toBe('app-3f1a-uuid');
    const config = gatewayConfigurationFor(
      { id: 'ch-1', type: ChannelType.TUI, slug: 'support', configuration: { bundleId: 'com.acme.help', signingCredentialId: 'c' } },
      VisitorAuthMode.PUBLIC_LINK,
    );
    expect(config.hostedChat).toEqual({ slug: 'app-ch-1', authMode: 'public_link' });
    expect(config.channelId).toBe('ch-1');
    expect(config).not.toHaveProperty('bundleId');
    expect(config).not.toHaveProperty('signingCredentialId');
  });

  it('limits each visitor like the web chat does, with no surface ceiling', () => {
    expect(rateLimitFor({ perUserRateLimit: 20, perIpRateLimit: 40 } as any, ChannelType.TUI)).toEqual({
      enabled: false,
      perVisitorPerHour: 20,
      perIpPerHour: 40,
    });
  });

  it('refuses a sign-in a terminal cannot do', () => {
    const shape = (authMode: VisitorAuthMode) => ({
      type: ChannelType.TUI,
      slug: 'support',
      configuration: { bundleId: 'com.acme.help' },
      branding: {},
      rules: { authMode, limits: { costCapCents: 50, perUserRateLimit: 10, perIpRateLimit: 10 } },
    });
    const codes = (mode: VisitorAuthMode) => checkChannel(shape(mode) as any).refusals.map((r) => r.code);
    expect(codes(VisitorAuthMode.OAUTH)).toContain('TERMINAL_SIGN_IN_UNSUPPORTED');
    expect(codes(VisitorAuthMode.EMAIL_OTP)).not.toContain('TERMINAL_SIGN_IN_UNSUPPORTED');
    expect(codes(VisitorAuthMode.PUBLIC_LINK)).not.toContain('TERMINAL_SIGN_IN_UNSUPPORTED');
  });

  it('puts a terminal channel live when it is built, and leaves other channels alone', async () => {
    const make = (type: string) => {
      const channel = { id: 'channel-1', agentId: 'agent-1', slug: 'acme', type };
      const channels = {
        manageableAgent: jest.fn().mockResolvedValue({ id: 'agent-1' }),
        get: jest.fn().mockResolvedValue(channel),
        publish: jest.fn().mockResolvedValue(channel),
      };
      const builds = { request: jest.fn().mockResolvedValue({ id: 'b-1', status: BuildStatus.QUEUED }) };
      const controller = new AgentChannelsController(channels as any, builds as any);
      return { controller, channels };
    };
    const req = { user: { id: 'u-1', currentOrganizationId: 'org-1' } };

    const tui = make('tui');
    await tui.controller.requestBuild('agent-1', 'channel-1', { platform: 'linux-x64' } as any, req);
    expect(tui.channels.publish).toHaveBeenCalledWith('org-1', 'agent-1', 'channel-1', expect.anything());

    const desktop = make('desktop');
    await desktop.controller.requestBuild('agent-1', 'channel-1', { platform: 'linux-x64' } as any, req);
    expect(desktop.channels.publish).not.toHaveBeenCalled();
  });
});

describe('build start time', () => {
  it('keeps startedAt on the copy the worker saves again when the build ends', async () => {
    const repo = { update: jest.fn().mockResolvedValue({}) };
    const service = new AppBuildsService(repo as any, {} as any, {} as any, {} as any);
    const build: any = { id: 'b-1', status: BuildStatus.QUEUED, startedAt: null };
    await service.markRunning(build);
    expect(build.status).toBe(BuildStatus.RUNNING);
    expect(build.startedAt).toBeInstanceOf(Date);
    expect(repo.update).toHaveBeenCalledWith({ id: 'b-1' }, { status: BuildStatus.RUNNING, startedAt: build.startedAt });
  });
});

describe('storage that cannot be written', () => {
  it('says so in a sentence instead of ENOENT', () => {
    const err = storageWriteError(Object.assign(new Error("ENOENT: no such file or directory, mkdir './uploads/x'"), { code: 'ENOENT' }));
    expect(err.message).toMatch(/File storage is not writable on this deployment \(ENOENT\)/);
    expect(err.message).toMatch(/STORAGE_TYPE=s3/);
    expect(err.message).not.toMatch(/uploads/);
    const other = new Error('boom');
    expect(storageWriteError(other)).toBe(other);
  });

  it('probes local storage with a real write, and refuses a build when it fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'storage-spec-'));
    try {
      const config = (values: Record<string, string>) => ({ get: (key: string, fallback?: any) => values[key] ?? fallback });
      expect(await new StorageService(config({ STORAGE_LOCAL_PATH: join(dir, 'ok') }) as any).writable()).toBeNull();

      chmodSync(dir, 0o500);
      const blocked = new StorageService(config({ STORAGE_LOCAL_PATH: join(dir, 'blocked') }) as any);
      const reason = await blocked.writable();
      expect(reason).toMatch(/File storage is not writable/);
      await expect(blocked.upload('app-builds/x', Buffer.from('a'), 'application/octet-stream')).rejects.toThrow(
        /File storage is not writable/,
      );

      const builds = new AppBuildsService({ count: jest.fn().mockResolvedValue(0) } as any, {} as any, {} as any, blocked);
      jest.spyOn(require('../build-toolchain'), 'toolchainReadiness').mockResolvedValue({ ready: true, missing: [], reason: null });
      const caps = await builds.capabilities(ChannelType.TUI);
      expect(caps.canBuild).toBe(false);
      expect(caps.buildReason).toBe(reason);
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
      jest.restoreAllMocks();
    }
  });

  it('keeps one bucket for several deployments under a prefix', () => {
    expect(normalizePrefix(' /staging/ ')).toBe('staging/');
    expect(normalizePrefix('')).toBe('');
    expect(() => normalizePrefix('../prod')).toThrow();
  });
});
