// Reads mail the staging-only SES inbox received, for one synthetic recipient. A message counts
// only if it was sent by the product, signed by its domain, and passed SES's own checks. Values
// it returns (a code, an invitation fragment) go to the caller, never to the log.

import { registerSecretValue } from "./filter.js";
import { accepted, decodeWords, parsePart, plainText, type Part } from "./mail-message.js";
import type { InboxObject } from "./preflight.js";

export interface InboxDeps {
  /** The staging zone, typed at run time. */
  zone: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  list(): Promise<InboxObject[]>;
  read(key: string): Promise<string>;
  remove(key: string): Promise<void>;
}

/**
 * `member-sign-in` is the parish app's six-digit code; `sign-in` is staff's eight-digit one, and
 * `email-change` the eight-digit one sent to prove a new sign-in address.
 */
export type MessageKind = "sign-in" | "email-change" | "member-sign-in" | "invitation";

/** What the local mail sink keeps. Only the fields the reader needs; the sink's own type fits. */
export type SinkRecord =
  | { kind: "otp"; to: string; code: string; at: Date }
  | { kind: "invitation"; to: string; link: string; at: Date }
  | { kind: "notice"; to: string; at: Date }
  | { kind: "form_notice"; to: string; at: Date }
  | { kind: "form_confirmation"; to: string; at: Date };

/**
 * The local target's inbox: the rehearsal's own mail sink, read in the same process. Nothing is
 * signed or scanned there, because nothing leaves the process. The staging reader's checks stay
 * with {@link InboxDeps}.
 */
export interface SinkInbox {
  sink: { records(): readonly SinkRecord[] };
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Where a run reads its mail from: the staging S3 inbox, or the local sink. */
export type InboxSource = InboxDeps | SinkInbox;

export function isSinkInbox(source: InboxSource): source is SinkInbox {
  return "sink" in source;
}

export const POLL_MS = 2_000;
export const TIMEOUT_MS = 60_000;

export class InboxTimeout extends Error {
  constructor(kind: MessageKind) {
    super(`no accepted ${kind} message arrived within ${TIMEOUT_MS / 1000} seconds`);
    this.name = "InboxTimeout";
  }
}

// ---- reading a message ------------------------------------------------------------------------

function extract(kind: MessageKind, part: Part): string | undefined {
  const subject = decodeWords(part.headers.get("subject") ?? "");
  const text = plainText(part) ?? "";
  if (kind === "sign-in") {
    if (subject !== "Your sign-in code") {
      return undefined;
    }
    return /(?<!\d)(\d{8})(?!\d)/.exec(text)?.[1];
  }
  if (kind === "email-change") {
    if (subject !== "Confirm your new Community Hub email") {
      return undefined;
    }
    return /(?<!\d)(\d{8})(?!\d)/.exec(text)?.[1];
  }
  if (kind === "member-sign-in") {
    if (subject !== "Your Parish Hub sign-in code") {
      return undefined;
    }
    // The parish's name comes before the code and may hold digits, so the code follows "is".
    return / is (\d{6})\./.exec(text)?.[1];
  }
  if (!subject.startsWith("You're invited to")) {
    return undefined;
  }
  const token = /#invite=([^\s"'<>]+)/.exec(text)?.[1];
  return token === undefined ? undefined : `#invite=${token}`;
}

/** The value the message carries, or undefined if it is not an accepted message of this kind. */
export function readAccepted(
  raw: string,
  zone: string,
  recipient: string,
  kind: MessageKind,
): string | undefined {
  const part = parsePart(raw);
  if (!(part.headers.get("to") ?? "").toLowerCase().includes(recipient.toLowerCase())) {
    return undefined;
  }
  if (!accepted(part, zone)) {
    return undefined;
  }
  return extract(kind, part);
}

/**
 * Polls the inbox, newest first, for one accepted message to one recipient, and deletes the one it
 * reads. Other messages are left where they are. Times out without naming any address.
 */
export async function readMessage(
  deps: InboxSource,
  want: { recipient: string; kind: MessageKind },
): Promise<string> {
  const value = await nextMessage(deps, want);
  // A code is told to the output filter as it is read, so a failure picture covers it too.
  registerSecretValue(value);
  return value;
}

async function nextMessage(
  deps: InboxSource,
  want: { recipient: string; kind: MessageKind },
): Promise<string> {
  if (isSinkInbox(deps)) {
    return readFromSink(deps, want);
  }
  const started = deps.now();
  const rejected = new Set<string>();
  for (;;) {
    const objects = (await deps.list()).sort(
      (a, b) => b.lastModified.getTime() - a.lastModified.getTime(),
    );
    for (const object of objects) {
      if (rejected.has(object.key)) {
        continue;
      }
      const value = readAccepted(await deps.read(object.key), deps.zone, want.recipient, want.kind);
      if (value !== undefined) {
        await deps.remove(object.key);
        return value;
      }
      rejected.add(object.key);
    }
    if (deps.now() - started >= TIMEOUT_MS) {
      throw new InboxTimeout(want.kind);
    }
    await deps.sleep(POLL_MS);
  }
}

const sameAddress = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** Each message is read once, as the staging reader deletes the one it reads. */
const taken = new WeakMap<object, Set<string>>();

function signature(record: SinkRecord, index: number): string {
  return `${index}|${record.kind}|${record.at.getTime()}|${record.to.toLowerCase()}`;
}

/** The newest not-yet-read message of this kind to this recipient, in the shape staging returns. */
async function readFromSink(
  deps: SinkInbox,
  want: { recipient: string; kind: MessageKind },
): Promise<string> {
  const started = deps.now();
  const seen = taken.get(deps.sink) ?? new Set<string>();
  taken.set(deps.sink, seen);
  for (;;) {
    const records = deps.sink.records();
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i];
      if (record === undefined || !sameAddress(record.to, want.recipient)) {
        continue;
      }
      const key = signature(record, i);
      if (seen.has(key)) {
        continue;
      }
      if ((want.kind === "sign-in" || want.kind === "email-change") && record.kind === "otp") {
        seen.add(key);
        return record.code;
      }
      // The sink keeps no purpose: a member's code is the six-digit one.
      if (want.kind === "member-sign-in" && record.kind === "otp" && /^\d{6}$/.test(record.code)) {
        seen.add(key);
        return record.code;
      }
      if (want.kind === "invitation" && record.kind === "invitation") {
        const token = /#invite=([^\s"'<>]+)/.exec(record.link)?.[1];
        if (token !== undefined) {
          seen.add(key);
          return `#invite=${token}`;
        }
      }
    }
    if (deps.now() - started >= TIMEOUT_MS) {
      throw new InboxTimeout(want.kind);
    }
    await deps.sleep(POLL_MS);
  }
}
