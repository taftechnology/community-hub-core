// The reminders staff get about a record and about volunteer checks. On staging they are read from
// the inbox bucket, locally from the rehearsal's mail sink. Everyone who can manage the screen gets
// one, so only the journey's own address is matched. The API's timers run every 60 seconds.

import { isSinkInbox, POLL_MS, type InboxSource } from "./inbox.js";
import { fromBucket } from "./list-inbox.js";

/** The part of the local mail sink that keeps reminders (tooling/local-stack's `MailSink`). */
export interface ReminderSink {
  newestRecordReminder(to: string): { title: string } | undefined;
  newestVolunteerReminder(to: string): { subject: string; text: string } | undefined;
}

/** Two passes of a timer and what one pass takes. */
export const REMINDER_TIMEOUT_MS = 150_000;
/** The bucket's clock and this machine's may differ by this much. */
const SKEW_MS = 60_000;

const VOLUNTEER_SUBJECT = "Volunteer checks need attention";

export class ReminderTimeout extends Error {
  constructor(what: "record" | "volunteer") {
    super(`no ${what} reminder arrived within ${REMINDER_TIMEOUT_MS / 1000} seconds`);
    this.name = "ReminderTimeout";
  }
}

export interface ReminderMail {
  /** Waits for the reminder about the record with this title. */
  recordReminder(recipient: string, title: string): Promise<void>;
  /** Waits for a volunteer reminder sent after `since`, and gives its words. */
  volunteerReminder(recipient: string, since: Date): Promise<string>;
}

async function poll(
  source: InboxSource,
  what: "record" | "volunteer",
  look: () => Promise<string | undefined>,
): Promise<string> {
  const started = source.now();
  for (;;) {
    const found = await look();
    if (found !== undefined) {
      return found;
    }
    if (source.now() - started >= REMINDER_TIMEOUT_MS) {
      throw new ReminderTimeout(what);
    }
    await source.sleep(POLL_MS);
  }
}

function reminderSink(sink: object): ReminderSink {
  if (!("newestRecordReminder" in sink) || !("newestVolunteerReminder" in sink)) {
    throw new Error("the local mail sink does not keep reminders");
  }
  return sink as unknown as ReminderSink;
}

export function reminderMail(source: InboxSource): ReminderMail {
  if (isSinkInbox(source)) {
    const sink = () => reminderSink(source.sink);
    return {
      async recordReminder(recipient, title) {
        await poll(source, "record", async () =>
          sink().newestRecordReminder(recipient)?.title === title ? title : undefined,
        );
      },
      // The sink is this process's own, so it holds nothing from an earlier run.
      volunteerReminder: (recipient) =>
        poll(source, "volunteer", async () => sink().newestVolunteerReminder(recipient)?.text),
    };
  }
  return {
    async recordReminder(recipient, title) {
      await poll(
        source,
        "record",
        fromBucket(source, recipient, (subject) =>
          subject === `Due soon: ${title}` ? subject : undefined,
        ),
      );
    },
    volunteerReminder: (recipient, since) =>
      poll(
        source,
        "volunteer",
        fromBucket(
          source,
          recipient,
          (subject, text) => (subject === VOLUNTEER_SUBJECT ? text : undefined),
          since.getTime() - SKEW_MS,
        ),
      ),
  };
}
