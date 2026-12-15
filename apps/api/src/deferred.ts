/**
 * Work that runs after an answer has gone out (a contact save, a mail). The handler starts it with
 * `run` and does not wait. At most `maxRunning` jobs run at once and at most `maxWaiting` wait; a
 * job beyond that is dropped and counted in the log by class only. A job that fails is class-logged
 * and never becomes an unhandled rejection. Nothing here keeps a request, a transaction or a
 * connection: a job is a function that opens its own.
 */
export const DEFERRED_MAX_RUNNING = 2;
export const DEFERRED_MAX_WAITING = 100;

export type DeferredLog = (
  message: "deferred_failed" | "deferred_dropped",
  fields: { errorClass: string },
) => void;

export type DeferredJob = () => Promise<unknown>;

export interface DeferredTracker {
  /** Starts the job now, queues it, or drops it. Never throws and never returns a promise. */
  run(job: DeferredJob): void;
  /**
   * Resolves when every running and queued job has settled, or when `wait(limitMs)` resolves,
   * whichever is first. `wait` is injected so a test settles it by hand.
   */
  drain(limitMs: number, wait: (ms: number) => Promise<void>): Promise<void>;
  size(): { readonly running: number; readonly waiting: number };
}

function errorClassOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "constructor" in error) {
    const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === "string" && name.length > 0) {
      return name;
    }
  }
  return typeof error;
}

export function createDeferredTracker(
  options: {
    readonly log?: DeferredLog;
    readonly maxRunning?: number;
    readonly maxWaiting?: number;
  } = {},
): DeferredTracker {
  const maxRunning = options.maxRunning ?? DEFERRED_MAX_RUNNING;
  const maxWaiting = options.maxWaiting ?? DEFERRED_MAX_WAITING;
  let running = 0;
  const waiting: DeferredJob[] = [];
  const idle: Array<() => void> = [];

  function note(message: "deferred_failed" | "deferred_dropped", errorClass: string): void {
    try {
      options.log?.(message, { errorClass });
    } catch {
      // A failing logger must not break the tracker.
    }
  }

  function settleIdle(): void {
    if (running === 0 && waiting.length === 0) {
      for (const resolve of idle.splice(0)) {
        resolve();
      }
    }
  }

  function start(job: DeferredJob): void {
    running += 1;
    let promise: Promise<unknown>;
    try {
      promise = Promise.resolve(job());
    } catch (error) {
      promise = Promise.reject(error);
    }
    void promise
      .then(
        () => undefined,
        (error: unknown) => {
          note("deferred_failed", errorClassOf(error));
        },
      )
      .then(() => {
        running -= 1;
        pump();
        settleIdle();
      });
  }

  function pump(): void {
    while (running < maxRunning) {
      const next = waiting.shift();
      if (next === undefined) {
        return;
      }
      start(next);
    }
  }

  return {
    run(job) {
      if (running < maxRunning) {
        start(job);
      } else if (waiting.length < maxWaiting) {
        waiting.push(job);
      } else {
        note("deferred_dropped", "QueueFull");
      }
    },
    drain(limitMs, wait) {
      if (running === 0 && waiting.length === 0) {
        return Promise.resolve();
      }
      const finished = new Promise<void>((resolve) => {
        idle.push(resolve);
      });
      return Promise.race([finished, wait(limitMs).catch(() => undefined)]);
    },
    size() {
      return { running, waiting: waiting.length };
    },
  };
}
