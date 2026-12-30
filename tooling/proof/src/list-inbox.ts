// List email as a recipient gets it: a broadcast, an announcement or the newsletter's
// confirmation. On staging it is read from the inbox bucket, locally from the rehearsal's mail
// sink. The links returned are secrets: they go to the caller, never to the log.

import { isSinkInbox, POLL_MS, TIMEOUT_MS, type InboxDeps, type InboxSource } from "./inbox.js";
import { accepted, decodeWords, parsePart, plainText, type Part } from "./mail-message.js";

/** The part of the local mail sink that keeps list email (tooling/local-stack's `MailSink`). */
export interface ListSink {
  newestListEmail(to: string): { subject: string; unsubscribeUrl: string } | undefined;
  newestNewsletterLink(to: string): string | undefined;
}

export class ListMailTimeout extends Error {
  constructor(what: "list email" | "newsletter confirmation") {
    super(`no accepted ${what} arrived within ${TIMEOUT_MS / 1000} seconds`);
    this.name = "ListMailTimeout";
  }
}

export interface ListMail {
  /** Waits for the list email whose subject holds `subject`, and gives its unsubscribe link. */
  unsubscribeLink(recipient: string, subject: string): Promise<string>;
  /** Waits for the newsletter's confirmation, and gives its link. */
  confirmationLink(recipient: string): Promise<string>;
  /**
   * Which of these arrived, by its place in the list: a list email with this subject, or any at
   * all. A newsletter confirmation is not a list email. Ask only once another recipient of the
   * send has it. SES and the bucket can deliver one send out of order, so on staging this keeps
   * looking for `ABSENT_MS`, for all of them together, and answers at once when one is there.
   */
  firstArrived(unwanted: readonly Unwanted[]): Promise<number | undefined>;
}

export interface Unwanted {
  recipient: string;
  subject?: string;
}

/** How long a bucket is watched before an email is said not to have arrived. */
export const ABSENT_MS = 30_000;

const CONFIRMATION = "Confirm your email for ";

function subjectOf(part: Part): string {
  // Two encoded words side by side are one text: the space between them is not part of it.
  return decodeWords((part.headers.get("subject") ?? "").replace(/\?=\s+=\?/g, "?==?"));
}

function isTo(part: Part, recipient: string): boolean {
  return (part.headers.get("to") ?? "").toLowerCase().includes(recipient.toLowerCase());
}

/** Polls for one value, and fails without naming an address. */
async function poll(
  source: InboxSource,
  what: "list email" | "newsletter confirmation",
  look: () => Promise<string | undefined>,
): Promise<string> {
  const started = source.now();
  for (;;) {
    const found = await look();
    if (found !== undefined) {
      return found;
    }
    if (source.now() - started >= TIMEOUT_MS) {
      throw new ListMailTimeout(what);
    }
    await source.sleep(POLL_MS);
  }
}

function listSink(sink: object): ListSink {
  if (!("newestListEmail" in sink) || !("newestNewsletterLink" in sink)) {
    throw new Error("the local mail sink does not keep list email");
  }
  return sink as unknown as ListSink;
}

/**
 * The newest accepted message to the recipient that `pick` takes a value from; it is deleted.
 * With `after`, a message stored before that time is left alone.
 */
export function fromBucket(
  deps: InboxDeps,
  recipient: string,
  pick: (subject: string, text: string) => string | undefined,
  after = 0,
): () => Promise<string | undefined> {
  const passed = new Set<string>();
  return async () => {
    const objects = (await deps.list()).sort(
      (a, b) => b.lastModified.getTime() - a.lastModified.getTime(),
    );
    for (const { key, lastModified } of objects) {
      if (passed.has(key) || lastModified.getTime() < after) {
        continue;
      }
      const part = parsePart(await deps.read(key));
      const value =
        isTo(part, recipient) && accepted(part, deps.zone)
          ? pick(subjectOf(part), plainText(part) ?? "")
          : undefined;
      if (value !== undefined) {
        await deps.remove(key);
        return value;
      }
      passed.add(key);
    }
    return undefined;
  };
}

export function listMail(source: InboxSource): ListMail {
  if (isSinkInbox(source)) {
    const sink = () => listSink(source.sink);
    return {
      unsubscribeLink: (recipient, subject) =>
        poll(source, "list email", async () => {
          const email = sink().newestListEmail(recipient);
          return email?.subject.includes(subject) === true ? email.unsubscribeUrl : undefined;
        }),
      confirmationLink: (recipient) =>
        poll(source, "newsletter confirmation", async () => sink().newestNewsletterLink(recipient)),
      async firstArrived(unwanted) {
        const found = unwanted.findIndex(
          ({ recipient, subject = "" }) =>
            sink().newestListEmail(recipient)?.subject.includes(subject) === true,
        );
        return found === -1 ? undefined : found;
      },
    };
  }
  return {
    unsubscribeLink: (recipient, subject) =>
      poll(
        source,
        "list email",
        fromBucket(source, recipient, (found, text) =>
          found.includes(subject)
            ? /^Unsubscribe: (https:\/\/\S+)\s*$/m.exec(text)?.[1]
            : undefined,
        ),
      ),
    confirmationLink: (recipient) =>
      poll(
        source,
        "newsletter confirmation",
        fromBucket(source, recipient, (found, text) =>
          found.startsWith(CONFIRMATION) ? /^(https:\/\/\S+)\s*$/m.exec(text)?.[1] : undefined,
        ),
      ),
    // Any message to the address counts here, accepted or not: this is asked to show that there
    // is none, so a message that failed a check must not be passed over.
    async firstArrived(unwanted) {
      // A stored message never changes, so one read is enough.
      const passed = new Set<string>();
      const started = source.now();
      for (;;) {
        for (const { key } of await source.list()) {
          if (passed.has(key)) {
            continue;
          }
          const part = parsePart(await source.read(key));
          const found = subjectOf(part);
          const at = unwanted.findIndex(
            ({ recipient, subject }) =>
              isTo(part, recipient) &&
              (subject === undefined ? !found.startsWith(CONFIRMATION) : found.includes(subject)),
          );
          if (at !== -1) {
            return at;
          }
          passed.add(key);
        }
        if (source.now() - started >= ABSENT_MS) {
          return undefined;
        }
        await source.sleep(POLL_MS);
      }
    },
  };
}
