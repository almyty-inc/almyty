/**
 * Cancelling a run stops the model calls it has in flight.
 *
 * Cancel only flipped the run's status; the worker found out when its call
 * returned. A wake cancelled 3 s after it started still ran its context
 * summary and its first model call to the end, about 30 s later, and was
 * billed for both ($0.17 to $0.31 on runs whose cost was $0 when they were
 * cancelled). Now each call the step processor makes carries an AbortSignal
 * that fires when the run ends: at once when the cancel lands in this
 * process (abortRunCalls), and within `intervalMs` when it lands in another
 * one (the run's status is read while the call runs).
 */

const watched = new Map<string, Set<AbortController>>();

/** Abort every call of this run in flight in this process. */
export function abortRunCalls(runId: string): number {
  const controllers = watched.get(runId);
  if (!controllers) return 0;
  for (const c of controllers) c.abort();
  return controllers.size;
}

/** How many calls of this run are watched in this process (for tests). */
export function watchedCalls(runId: string): number {
  return watched.get(runId)?.size ?? 0;
}

export interface RunCancelWatch {
  signal: AbortSignal;
  /** Stop watching (the call is done). Always call it, in a finally. */
  stop(): void;
}

/**
 * Watch a run while one of its calls is in flight: the signal aborts when
 * `ended()` says the run is over (read every `intervalMs`) or abortRunCalls
 * is called for it here.
 */
export function watchRunCancel(runId: string, ended: () => Promise<boolean>, intervalMs = 1000): RunCancelWatch {
  const controller = new AbortController();
  let set = watched.get(runId);
  if (!set) watched.set(runId, (set = new Set()));
  set.add(controller);
  let checking = false;
  const timer = setInterval(() => {
    if (checking || controller.signal.aborted) return;
    checking = true;
    ended()
      .then((over) => {
        if (over) controller.abort();
      })
      .catch(() => undefined)
      .finally(() => {
        checking = false;
      });
  }, intervalMs);
  timer.unref?.();
  const stop = () => {
    clearInterval(timer);
    const live = watched.get(runId);
    live?.delete(controller);
    if (live && !live.size) watched.delete(runId);
  };
  return { signal: controller.signal, stop };
}
