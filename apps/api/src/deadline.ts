/** Thrown when the work has not settled when its budget runs out. The work itself is not cancelled. */
export class DeadlineExceeded extends Error {
  readonly ms: number;

  constructor(ms: number) {
    super("deadline_exceeded");
    this.name = "DeadlineExceeded";
    this.ms = ms;
  }
}

/** A time budget for one piece of work. Injected, so a test can answer at once and read `ms`. */
export type DeadlineRunner = <T>(ms: number, work: () => Promise<T>) => Promise<T>;

/**
 * Runs `work` and rejects with DeadlineExceeded if it has not settled within `ms`. The timer is
 * cleared as soon as the work settles, so no timer outlives the request. A caller must make the
 * work idempotent: after a deadline it may still finish in the background.
 */
export function withDeadline<T>(ms: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineExceeded(ms)), ms);
  });
  return Promise.race([Promise.resolve().then(work), expired]).finally(() => {
    clearTimeout(timer);
  });
}
