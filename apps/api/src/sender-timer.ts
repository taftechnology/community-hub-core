// The timer of a sender that works a queue: one pass at a time, the next at once while there is
// work, otherwise after 10 seconds.

const IDLE_MS = 10_000;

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
  };
  readonly log: (step: "pass", fields: { errorClass: string }) => void;
  /** How long until the first pass; at once when unset. */
  readonly firstAfterMs?: number;
}): SenderTimer {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inHand: Promise<void> = Promise.resolve();

  async function tick(): Promise<void> {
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
