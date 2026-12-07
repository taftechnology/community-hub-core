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
}

export function createLimiter(now: () => number = Date.now): Limiter {
  const starts = new Map<string, number[]>();
  return {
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
