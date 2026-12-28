import { AppBuildsService } from '../app-builds.service';
import { BuildStatus } from '../../../entities/app-build.entity';
import { ChannelStatus, ChannelType } from '../../../entities/agent-channel.entity';

/**
 * A desktop or terminal app channel is never published, so its status has
 * to follow its builds; it used to read "Draft" whatever they did.
 */
describe('AppBuildsService - the channel status follows its builds', () => {
  const makeService = () => {
    const buildRepository = {
      create: jest.fn((dto: any) => ({ id: 'build-1', ...dto })),
      save: jest.fn(async (row: any) => row),
      count: jest.fn().mockResolvedValue(0),
      find: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const channelRepository = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
    const storage = { upload: jest.fn().mockResolvedValue(undefined), writable: jest.fn().mockResolvedValue(null) };
    const service = new AppBuildsService(
      buildRepository as any,
      channelRepository as any,
      { add: jest.fn().mockResolvedValue({ id: 'job-1' }) } as any,
      storage as any,
    );
    (service as any).toolchain = {
      available: async () => true,
      version: async () => ({ ok: true, version: '1.2.0' }),
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    };
    return { service, buildRepository, channelRepository };
  };

  const build = (over: Record<string, unknown> = {}): any => ({
    id: 'build-1',
    organizationId: 'org-1',
    channelId: 'channel-1',
    target: ChannelType.TUI,
    platform: 'linux-x64',
    status: BuildStatus.RUNNING,
    ...over,
  });

  it('marks the channel building once a build is queued', async () => {
    const { service, channelRepository } = makeService();
    await service.request(
      'org-1',
      { id: 'channel-1', agentId: 'agent-1', type: ChannelType.TUI, configuration: {} },
      { platform: 'linux-x64' } as any,
      'user-1',
    );
    expect(channelRepository.update).toHaveBeenCalledWith({ id: 'channel-1' }, { status: ChannelStatus.BUILDING });
  });

  it('leaves the channel alone when the build is refused before it is queued', async () => {
    const { service, channelRepository } = makeService();
    await expect(
      service.request(
        'org-1',
        { id: 'channel-1', agentId: 'agent-1', type: ChannelType.TUI, configuration: {} },
        { platform: 'not-a-platform' } as any,
        'user-1',
      ),
    ).rejects.toThrow(/Unknown platform/);
    expect(channelRepository.update).not.toHaveBeenCalled();
  });

  it('marks the channel built when a build succeeds', async () => {
    const { service, channelRepository } = makeService();
    await service.succeed(build(), Buffer.from('bin'), { signed: false, log: '' });
    expect(channelRepository.update).toHaveBeenCalledWith({ id: 'channel-1' }, { status: ChannelStatus.BUILT });
  });

  it('marks the channel build failed when a build fails', async () => {
    const { service, channelRepository } = makeService();
    await service.fail(build(), 'bun missing', '');
    expect(channelRepository.update).toHaveBeenCalledWith({ id: 'channel-1' }, { status: ChannelStatus.FAILED });
  });

  it('marks the channel build failed when a stuck build is given up on', async () => {
    const { service, buildRepository, channelRepository } = makeService();
    buildRepository.find.mockResolvedValue([build({ status: BuildStatus.QUEUED })]);
    await service.failStaleBuilds(new Date(Date.now() + 365 * 24 * 3600 * 1000));
    expect(channelRepository.update).toHaveBeenCalledWith({ id: 'channel-1' }, { status: ChannelStatus.FAILED });
  });

  it('keeps the build outcome when the channel cannot be updated', async () => {
    const { service, channelRepository } = makeService();
    channelRepository.update.mockRejectedValue(new Error('db down'));
    const saved = await service.fail(build(), 'bun missing', '');
    expect(saved.status).toBe(BuildStatus.FAILED);
  });
});
