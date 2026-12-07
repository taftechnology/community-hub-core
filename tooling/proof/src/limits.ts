// Email-code starts per address in the last hour. The product limits them; the harness stops
// itself before a fifth so a run never trips that limit. Counts live in this process only.

export const MAX_STARTS_PER_HOUR = 4;
const HOUR_MS = 60 * 60 * 1000;

export class EmailCodeLimitExceeded extends Error {
  constructor() {
    super(`email-code limit reached: ${MAX_STARTS_PER_HOUR} starts in an hour for one address`);
    this.name = "EmailCodeLimitExceeded";
  }
}

export interface Limiter {
  /** Records one start for an address, or throws before the start that would be the fifth. */
  recordStart(address: string): void;
  /** The starts still inside the hour, by address, as times in milliseconds. */
  snapshot(): Record<string, number[]>;
  /** Replaces the starts with an earlier snapshot. */
  load(starts: Readonly<Record<string, readonly number[]>>): void;
  /** How long until an address has room for `starts` more starts. Zero when it has room now. */
  msUntilFree(address: string, starts: number): number;
}

export function createLimiter(now: () => number = Date.now): Limiter {
  const starts = new Map<string, number[]>();
  const recentOf = (address: string): number[] => {
    const current = now();
    return (starts.get(address) ?? []).filter((at) => current - at < HOUR_MS);
  };
  return {
    snapshot() {
      const result: Record<string, number[]> = {};
      for (const address of starts.keys()) {
        const recent = recentOf(address);
        if (recent.length > 0) {
          result[address] = recent;
        }
      }
      return result;
    },
    load(saved) {
      starts.clear();
      for (const [address, times] of Object.entries(saved)) {
        starts.set(address, [...times]);
      }
    },
    msUntilFree(address, needed) {
      const recent = recentOf(address);
      // Room for `needed` more means at most MAX - needed may remain: the oldest age out first.
      const mustLeave = recent.length + needed - MAX_STARTS_PER_HOUR;
      const oldest = recent[mustLeave - 1];
      return oldest === undefined ? 0 : oldest + HOUR_MS - now();
    },
    recordStart(address) {
      const current = now();
      const recent = (starts.get(address) ?? []).filter((at) => current - at < HOUR_MS);
      if (recent.length >= MAX_STARTS_PER_HOUR) {
        starts.set(address, recent);
        throw new EmailCodeLimitExceeded();
      }
      recent.push(current);
      starts.set(address, recent);
    },
  };
}

/**
 * Before a resume, waits until each address has room for the starts its journey needs. It prints
 * the longest wait in minutes and never an address.
 */
export async function waitForEmailStarts(options: {
  limiter: Limiter;
  needs: readonly { address: string; starts: number }[];
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}): Promise<void> {
  const wait = Math.max(
    0,
    ...options.needs.map((need) => options.limiter.msUntilFree(need.address, need.starts)),
  );
  if (wait <= 0) {
    return;
  }
  options.log(`email-code limit: waiting ${Math.ceil(wait / 60_000)} min for a free start`);
  await options.sleep(wait);
}
