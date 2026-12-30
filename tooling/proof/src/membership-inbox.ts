// The email a member gets when staff add them. On staging it is read from the inbox bucket, locally
// from the rehearsal's mail sink. The API's timer for these runs every 60 seconds.

import { isSinkInbox, POLL_MS, type InboxSource } from "./inbox.js";
import { fromBucket } from "./list-inbox.js";

/** The part of the local mail sink that keeps these (tooling/local-stack's `MailSink`). */
export interface MembershipSink {
  newestMembershipEmail(to: string): { subject: string; text: string } | undefined;
}

/** Two passes of the timer and what one pass takes. */
export const MEMBERSHIP_TIMEOUT_MS = 150_000;

export class MembershipMailTimeout extends Error {
  constructor() {
    super(`no membership email arrived within ${MEMBERSHIP_TIMEOUT_MS / 1000} seconds`);
    this.name = "MembershipMailTimeout";
  }
}

export interface MembershipMail {
  /** Waits for the email to this person with this subject, and gives its words. */
  words(recipient: string, subject: string): Promise<string>;
}

function membershipSink(sink: object): MembershipSink {
  if (!("newestMembershipEmail" in sink)) {
    throw new Error("the local mail sink does not keep membership emails");
  }
  return sink as unknown as MembershipSink;
}

export function membershipMail(source: InboxSource): MembershipMail {
  return {
    async words(recipient, subject) {
      // The subject carries the run's own id, so an earlier run's email is never taken.
      const look = isSinkInbox(source)
        ? async () => {
            const email = membershipSink(source.sink).newestMembershipEmail(recipient);
            return email?.subject === subject ? email.text : undefined;
          }
        : fromBucket(source, recipient, (found, text) => (found === subject ? text : undefined));
      const started = source.now();
      for (;;) {
        const found = await look();
        if (found !== undefined) {
          return found;
        }
        if (source.now() - started >= MEMBERSHIP_TIMEOUT_MS) {
          throw new MembershipMailTimeout();
        }
        await source.sleep(POLL_MS);
      }
    },
  };
}
