import { GetAccountCommand, type GetAccountCommandOutput } from "@aws-sdk/client-sesv2";
import type { SendBrake } from "@community-hub/communications";

import { errorClassOf } from "./ses-form-notice.js";

export type { SendBrake };

// The daily brake (ADR 0047): broadcasts, announcements and newsletter confirmations wait once
// half of the account's 24-hour sending limit is used, so that sign-in codes and other single
// emails always have the other half.

const READ_EVERY_MS = 5 * 60_000;
// How long the last reading counts while SES can't be asked.
const READING_GOOD_MS = 60 * 60_000;
const DEADLINE_MS = 5_000;

export interface SesAccountClient {
  send(
    command: GetAccountCommand,
    options?: { abortSignal?: AbortSignal },
  ): Promise<GetAccountCommandOutput>;
}

export function createSesSendBrake(options: {
  readonly client: () => SesAccountClient;
  readonly now: () => Date;
  // When it starts and stops holding. An error class at most.
  readonly log: (
    message: "send_brake_on" | "send_brake_off",
    fields: { errorClass?: string },
  ) => void;
}): SendBrake {
  let reading: { sent: number; limit: number; at: number } | undefined;
  // Handed to SES since the reading was asked for.
  let own = 0;
  let askedAt = Number.NEGATIVE_INFINITY;
  let asking: Promise<void> | undefined;
  let failure: string | undefined;
  let holding = false;

  // Bounded here as well: an abort signal may not cover every step of a call.
  async function getAccount(): Promise<GetAccountCommandOutput> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("timeout"));
      }, DEADLINE_MS);
    });
    try {
      const sending = options.client().send(new GetAccountCommand({}), {
        abortSignal: controller.signal,
      });
      sending.catch(() => {});
      return await Promise.race([sending, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function read(at: number): Promise<void> {
    const before = own;
    try {
      const quota = (await getAccount()).SendQuota;
      const sent = quota?.SentLast24Hours;
      const limit = quota?.Max24HourSend;
      if (typeof sent !== "number" || typeof limit !== "number") {
        throw new TypeError("SES answered without a quota");
      }
      reading = { sent, limit, at };
      own -= before;
      failure = undefined;
    } catch (error) {
      failure = errorClassOf(error) ?? "Error";
    }
  }

  function atHalf(now: number): boolean {
    if (reading === undefined || now - reading.at > READING_GOOD_MS) {
      return true;
    }
    // -1 is no limit.
    return reading.limit >= 0 && reading.sent + own >= reading.limit / 2;
  }

  return {
    async holds() {
      const now = options.now().getTime();
      if (asking === undefined && now - askedAt >= READ_EVERY_MS) {
        askedAt = now;
        asking = read(now).finally(() => {
          asking = undefined;
        });
      }
      await asking;
      const held = atHalf(options.now().getTime());
      if (held !== holding) {
        holding = held;
        options.log(
          held ? "send_brake_on" : "send_brake_off",
          held && failure !== undefined ? { errorClass: failure } : {},
        );
      }
      return held;
    },
    sent() {
      own += 1;
    },
  };
}
