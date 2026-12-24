// The timer of a sender that works a queue: one pass at a time, the next at once while there is
// work, otherwise after 10 seconds. Once an hour it also purges.

const IDLE_MS = 10_000;
const PURGE_EVERY_MS = 60 * 60_000;

export interface SenderTimer {
  // Stops claiming, and resolves when the pass in hand has ended.
  stop(): Promise<void>;
}

function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

export function startSenderTimer(options: {
  readonly sender: {
    pass(stopping?: () => boolean): Promise<boolean>;
    purge(): Promise<number>;
  };
  readonly log: (step: "pass" | "purge", fields: { errorClass: string }) => void;
  /** How long until the first pass; at once when unset. */
  readonly firstAfterMs?: number;
}): SenderTimer {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();
  let purgedAt = Number.NEGATIVE_INFINITY;

  async function tick(): Promise<void> {
    if (Date.now() - purgedAt >= PURGE_EVERY_MS) {
      purgedAt = Date.now();
      try {
        await options.sender.purge();
      } catch (error) {
        options.log("purge", { errorClass: errorClassOf(error) });
      }
    }
    let worked = false;
    try {
      worked = await options.sender.pass(() => stopped);
    } catch (error) {
      options.log("pass", { errorClass: errorClassOf(error) });
    }
    schedule(worked ? 0 : IDLE_MS);
  }

  function schedule(ms: number): void {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      inHand = tick();
    }, ms);
    timer.unref();
  }

  schedule(options.firstAfterMs ?? 0);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      return inHand;
    },
  };
}
