/**
 * A build's state as the control MCP reports it, with what a client needs
 * to wait on it without guessing.
 *
 * Second Look 2: Claude Code polled list_builds at 12:41:58 ("running"),
 * slept 240 s, then slept 540 s more in the same turn as the call that
 * said "succeeded". 12 of 20 minutes went to waiting on a finished build.
 * So every report says whether the build is done, and a running one says
 * when to look again (from how long this channel's earlier builds of the
 * same kind took); wait_for_build blocks until it finishes or a short
 * timeout passes.
 */

/** The fields of an AppBuild these read. */
export interface BuildLike {
  id: string;
  target: string;
  platform: string;
  version: string | null;
  status: string;
  signed?: boolean;
  error?: string | null;
  createdAt?: Date | string | null;
  startedAt?: Date | string | null;
  finishedAt?: Date | string | null;
}

/** The longest one wait_for_build call blocks: under the 60 s an ingress allows a request. */
export const BUILD_WAIT_MAX_SECONDS = 55;
/** How long wait_for_build blocks when the caller does not say. */
export const BUILD_WAIT_DEFAULT_SECONDS = 45;
/** How often wait_for_build looks at the build while it waits. */
export const BUILD_WAIT_INTERVAL_MS = 3_000;

/** What a build of each kind takes when the channel has none to go by. */
const TYPICAL_SECONDS: Record<string, number> = { desktop: 210, tui: 60 };

const DONE = new Set(['succeeded', 'failed']);

export function isBuildDone(build: Pick<BuildLike, 'status'>): boolean {
  return DONE.has(build.status);
}

function ms(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * How long a build like this one takes: the median of this channel's
 * finished builds of the same kind and platform, else a typical figure.
 */
export function typicalBuildSeconds(build: BuildLike, history: BuildLike[]): number {
  const took = history
    .filter((b) => b.id !== build.id && b.status === 'succeeded' && b.target === build.target && b.platform === build.platform)
    .map((b) => {
      const start = ms(b.startedAt) ?? ms(b.createdAt);
      const end = ms(b.finishedAt);
      return start !== null && end !== null && end > start ? (end - start) / 1000 : null;
    })
    .filter((s): s is number => s !== null)
    .sort((a, b) => a - b);
  if (took.length) return Math.round(took[Math.floor(took.length / 2)]);
  return TYPICAL_SECONDS[build.target] ?? TYPICAL_SECONDS.desktop;
}

/**
 * When to look at an unfinished build again, in seconds: what is left of
 * its typical time, at least 10 and at most BUILD_WAIT_MAX_SECONDS, so a
 * client never sleeps far past the finish. Null once it is done.
 */
export function pollAfterSeconds(build: BuildLike, history: BuildLike[], now = Date.now()): number | null {
  if (isBuildDone(build)) return null;
  const started = ms(build.startedAt) ?? ms(build.createdAt) ?? now;
  const left = typicalBuildSeconds(build, history) - (now - started) / 1000;
  return Math.min(BUILD_WAIT_MAX_SECONDS, Math.max(10, Math.round(left)));
}

/** One build as list_builds and wait_for_build return it. */
export function buildReport(build: BuildLike, history: BuildLike[], now = Date.now()) {
  const done = isBuildDone(build);
  const after = pollAfterSeconds(build, history, now);
  return {
    id: build.id,
    type: build.target,
    platform: build.platform,
    version: build.version,
    status: build.status,
    done,
    signed: !!build.signed,
    ...(build.status === 'failed' && build.error ? { error: build.error } : {}),
    ...(after !== null
      ? { pollAfterSeconds: after, typicalSeconds: typicalBuildSeconds(build, history) }
      : {}),
  };
}

/**
 * Wait for a build to finish, looking every `intervalMs`, for at most
 * `timeoutMs`. Hands back the build as last seen (done or not), or null
 * when it does not exist.
 */
export async function waitForBuild<B extends BuildLike>(
  load: () => Promise<B | null>,
  options: { timeoutMs: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<B | null> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((t: number) => new Promise<void>((resolve) => setTimeout(resolve, t)));
  const interval = options.intervalMs ?? BUILD_WAIT_INTERVAL_MS;
  const deadline = now() + Math.max(0, options.timeoutMs);
  for (;;) {
    const build = await load();
    if (!build || isBuildDone(build)) return build;
    const left = deadline - now();
    if (left <= 0) return build;
    await sleep(Math.min(interval, left));
  }
}

/** The seconds a wait_for_build call asked for, kept within bounds. */
export function waitSeconds(requested: unknown): number {
  const n = Number(requested);
  if (requested === undefined || requested === null || !Number.isFinite(n)) return BUILD_WAIT_DEFAULT_SECONDS;
  return Math.min(BUILD_WAIT_MAX_SECONDS, Math.max(0, Math.floor(n)));
}
