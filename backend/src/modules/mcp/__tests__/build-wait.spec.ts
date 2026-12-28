import {
  BUILD_WAIT_DEFAULT_SECONDS,
  BUILD_WAIT_MAX_SECONDS,
  buildReport,
  pollAfterSeconds,
  typicalBuildSeconds,
  waitForBuild,
  waitSeconds,
} from '../build-wait';

/**
 * Second Look 2: Claude Code slept 540 s on a build that had finished,
 * because nothing it was given said when to look again. These hold the
 * signal a client waits on.
 */
const at = (s: number) => new Date(Date.UTC(2026, 11, 28, 12, 0, 0) + s * 1000);
const NOW = at(0).getTime();

const build = (over: Record<string, any> = {}) => ({
  id: 'b-new',
  target: 'desktop',
  platform: 'macos-arm64',
  version: '1.0.0',
  status: 'running',
  signed: false,
  startedAt: at(-60),
  ...over,
});

describe('build-wait', () => {
  const history = [
    build({ id: 'b1', status: 'succeeded', startedAt: at(-1000), finishedAt: at(-800) }), // 200 s
    build({ id: 'b2', status: 'succeeded', startedAt: at(-2000), finishedAt: at(-1790) }), // 210 s
    build({ id: 'b3', status: 'succeeded', startedAt: at(-3000), finishedAt: at(-2780) }), // 220 s
    build({ id: 'b4', status: 'succeeded', platform: 'linux-x64', startedAt: at(-4000), finishedAt: at(-3990) }),
    build({ id: 'b5', status: 'failed', startedAt: at(-5000), finishedAt: at(-4999) }),
  ];

  it("takes a build's typical time from this channel's finished builds of the same kind", () => {
    expect(typicalBuildSeconds(build(), history)).toBe(210);
    // None to go by: a typical figure for the kind.
    expect(typicalBuildSeconds(build({ target: 'tui' }), [])).toBe(60);
  });

  it('says to look again when the rest of that time is up, never far past the finish', () => {
    // 60 s in, 150 s left: capped at the longest wait one call allows.
    expect(pollAfterSeconds(build(), history, NOW)).toBe(BUILD_WAIT_MAX_SECONDS);
    // 190 s in: 20 s left.
    expect(pollAfterSeconds(build({ startedAt: at(-190) }), history, NOW)).toBe(20);
    // Overdue: soon, but not in a tight loop.
    expect(pollAfterSeconds(build({ startedAt: at(-900) }), history, NOW)).toBe(10);
    expect(pollAfterSeconds(build({ status: 'succeeded' }), history, NOW)).toBeNull();
  });

  it('reports done and leaves out when-to-look for a finished build; carries a failure reason', () => {
    expect(buildReport(build({ status: 'succeeded', finishedAt: at(0) }), history, NOW)).toEqual({
      id: 'b-new', type: 'desktop', platform: 'macos-arm64', version: '1.0.0', status: 'succeeded', done: true, signed: false,
    });
    expect(buildReport(build({ status: 'failed', error: 'Packaging failed.' }), history, NOW)).toMatchObject({ done: true, error: 'Packaging failed.' });
    expect(buildReport(build(), history, NOW)).toMatchObject({ done: false, pollAfterSeconds: 55, typicalSeconds: 210 });
  });

  it('waits until the build finishes, looking at an interval, and stops at the timeout', async () => {
    let clock = 0;
    const sleep = jest.fn(async (ms: number) => {
      clock += ms;
    });
    const states = ['queued', 'running', 'succeeded'];
    const load = jest.fn(async () => build({ status: states.shift() ?? 'succeeded' }));
    const done = await waitForBuild(load, { timeoutMs: 30_000, intervalMs: 3_000, sleep, now: () => clock });
    expect(done?.status).toBe('succeeded');
    expect(load).toHaveBeenCalledTimes(3);

    clock = 0;
    const stuck = jest.fn(async () => build());
    const last = await waitForBuild(stuck, { timeoutMs: 10_000, intervalMs: 3_000, sleep, now: () => clock });
    expect(last?.status).toBe('running');
    expect(clock).toBe(10_000);
  });

  it('keeps the wait within bounds', () => {
    expect(waitSeconds(undefined)).toBe(BUILD_WAIT_DEFAULT_SECONDS);
    expect(waitSeconds(600)).toBe(BUILD_WAIT_MAX_SECONDS);
    expect(waitSeconds(-5)).toBe(0);
    expect(waitSeconds('abc')).toBe(BUILD_WAIT_DEFAULT_SECONDS);
  });
});
