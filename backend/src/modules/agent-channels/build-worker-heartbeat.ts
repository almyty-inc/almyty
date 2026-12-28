import { hostname } from 'os';

import type { SigningKind } from './build-targets';
import { signingReadiness } from './build-signing';
import { ToolchainRunner, TOOL_FOR_TARGET, targetLabel, toolchainReadiness } from './build-toolchain';

/**
 * What the build workers can do, as they say it themselves.
 *
 * When builds run on a dedicated worker (APP_BUILD_MODE=worker on the
 * worker, off on the API), the API pod has no toolchain to probe, and
 * answering "yes, everything" from what the worker image is supposed to
 * carry let the panel offer a build no running machine could do. Each
 * worker instead publishes, every HEARTBEAT_INTERVAL_MS, what it checked
 * on itself; the API reads the fresh records and answers from those
 * (docs/builder-image-topology.md, "Readiness and rollout").
 *
 * Kept in Redis, which the build queue already needs, as one hash with a
 * field per worker. A worker that stops refreshing its field drops out
 * after HEARTBEAT_FRESH_MS.
 */

export const WORKER_HEARTBEAT_KEY = 'almyty:app-build:workers';
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const HEARTBEAT_FRESH_MS = 90_000;
/** Fields older than this are removed when read, so dead pods do not pile up. */
export const HEARTBEAT_FORGET_MS = 60 * 60 * 1000;

/** The targets a worker reports on: every one that produces a file. */
const BUILD_TARGETS = Object.keys(TOOL_FOR_TARGET);
const SIGNING_KINDS: SigningKind[] = ['apple', 'authenticode'];

export interface Readiness {
  ready: boolean;
  /** What the person pressing Build reads. */
  reason: string | null;
  /** The operator's version, for the log. */
  detail?: string | null;
}

export interface WorkerHeartbeat {
  worker: string;
  /** Epoch milliseconds of the check. */
  at: number;
  /** The image the worker runs, when the deployment says (APP_BUILDER_IMAGE). */
  image: string | null;
  targets: Record<string, Readiness>;
  signing: Partial<Record<SigningKind, Readiness>>;
}

/** Check this host the way a build would, for one heartbeat. */
export async function collectHeartbeat(
  runner: ToolchainRunner,
  options: { now?: number; worker?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<WorkerHeartbeat> {
  const env = options.env ?? process.env;
  const targets: Record<string, Readiness> = {};
  for (const target of BUILD_TARGETS) {
    const result = await toolchainReadiness(target, runner);
    targets[target] = { ready: result.ready, reason: result.reason, detail: result.detail ?? null };
  }
  const signing: Partial<Record<SigningKind, Readiness>> = {};
  for (const kind of SIGNING_KINDS) {
    const result = await signingReadiness(kind, runner);
    signing[kind] = { ready: result.ready, reason: result.reason };
  }
  return {
    worker: options.worker ?? hostname(),
    at: options.now ?? Date.now(),
    image: env.APP_BUILDER_IMAGE || null,
    targets,
    signing,
  };
}

/** The records in the hash that are fresh enough to trust, and the fields that are long dead. */
export function readHeartbeats(
  raw: Record<string, string> | null | undefined,
  now: number = Date.now(),
): { fresh: WorkerHeartbeat[]; forgotten: string[] } {
  const fresh: WorkerHeartbeat[] = [];
  const forgotten: string[] = [];
  for (const [field, value] of Object.entries(raw ?? {})) {
    let record: WorkerHeartbeat | null = null;
    try {
      record = JSON.parse(value);
    } catch {
      record = null;
    }
    const age = record && typeof record.at === 'number' ? now - record.at : Infinity;
    if (age <= HEARTBEAT_FRESH_MS && record?.targets) fresh.push(record);
    else if (age > HEARTBEAT_FORGET_MS) forgotten.push(field);
  }
  return { fresh, forgotten };
}

/** Said when no worker is running at all. */
export function noWorkerReason(target: string): string {
  return `${targetLabel(target)}s can't be built right now because no build machine is running. Try again in a few minutes.`;
}

/**
 * What the fleet can do for one target: buildable when any fresh worker
 * can build it, and each signing kind ready when a worker that can build
 * it can also sign.
 */
export function fleetReadiness(
  workers: WorkerHeartbeat[],
  target: string,
  kinds: SigningKind[],
): {
  canBuild: boolean;
  buildReason: string | null;
  detail: string | null;
  signing: Array<{ kind: SigningKind; ready: boolean; reason: string | null }>;
} {
  if (workers.length === 0) {
    return {
      canBuild: false,
      buildReason: noWorkerReason(target),
      detail: `No app-builder worker has reported in the last ${HEARTBEAT_FRESH_MS / 1000} seconds (APP_BUILD_MODE=worker).`,
      signing: kinds.map((kind) => ({ kind, ready: false, reason: noWorkerReason(target) })),
    };
  }

  const able = workers.filter((worker) => worker.targets[target]?.ready);
  if (able.length === 0) {
    const first = workers.find((worker) => worker.targets[target]) ?? workers[0];
    const said = first.targets[target];
    return {
      canBuild: false,
      buildReason: said?.reason ?? `${targetLabel(target)} cannot be built on this deployment.`,
      detail: said?.detail ? `${first.worker}: ${said.detail}` : null,
      signing: kinds.map((kind) => ({ kind, ready: false, reason: said?.reason ?? null })),
    };
  }

  return {
    canBuild: true,
    buildReason: null,
    detail: null,
    signing: kinds.map((kind) => {
      const signer = able.find((worker) => worker.signing[kind]?.ready);
      return signer
        ? { kind, ready: true, reason: null }
        : { kind, ready: false, reason: able[0].signing[kind]?.reason ?? null };
    }),
  };
}
