// Reads mail the staging-only SES inbox received, for one synthetic recipient. A message counts
// only if it was sent by the product, signed by its domain, and passed SES's own checks. Values
// it returns (a code, an invitation fragment) go to the caller, never to the log.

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

// ---- message parsing --------------------------------------------------------------------------

interface Part {
  /** First occurrence of each header, lower-case name. SES puts its own header on top. */
  headers: Map<string, string>;
  body: string;
}

function parsePart(raw: string): Part {
  const split = /\r?\n\r?\n/.exec(raw);
  const head = split === null ? raw : raw.slice(0, split.index);
  const body = split === null ? "" : raw.slice(split.index + split[0].length);
  const headers = new Map<string, string>();
  const unfolded = head.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) {
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!headers.has(name)) {
      headers.set(name, line.slice(colon + 1).trim());
    }
  }
  return { headers, body };
}

function decodeQuotedPrintable(text: string): string {
  const joined = text.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i += 1) {
    const char = joined.charAt(i);
    const hex = joined.slice(i + 1, i + 3);
    if (char === "=" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(char, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeBody(part: Part): string {
  const encoding = (part.headers.get("content-transfer-encoding") ?? "").toLowerCase();
  if (encoding === "base64") {
    return Buffer.from(part.body.replace(/\s+/g, ""), "base64").toString("utf8");
  }
  if (encoding === "quoted-printable") {
    return decodeQuotedPrintable(part.body);
  }
  return part.body;
}

function plainText(part: Part, nested = false): string | undefined {
  const type = part.headers.get("content-type") ?? (nested ? "" : "text/plain");
  const boundary = /boundary="?([^";\s]+)"?/i.exec(type)?.[1];
  if (/^multipart\//i.test(type) && boundary !== undefined) {
    for (const piece of part.body.split(`--${boundary}`)) {
      const found = plainText(parsePart(piece.replace(/^\r?\n/, "")), true);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  return /^text\/plain/i.test(type) ? decodeBody(part) : undefined;
}

function decodeWords(text: string): string {
  return text.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_whole, _charset, kind, data) =>
    String(kind).toUpperCase() === "B"
      ? Buffer.from(String(data), "base64").toString("utf8")
      : decodeQuotedPrintable(String(data).replace(/_/g, " ")),
  );
}

function addressOf(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const inside = /<([^>]+)>/.exec(header)?.[1];
  return (inside ?? header).trim().toLowerCase();
}

// ---- acceptance checks ------------------------------------------------------------------------

function insideDomain(domain: string, sending: string): boolean {
  return domain === sending || domain.endsWith(`.${sending}`);
}

function dkimPassesFor(authResults: string, sending: string): boolean {
  return authResults.split(";").some((clause) => {
    const text = clause.trim().toLowerCase();
    if (!/^dkim=pass(\s|$)/.test(text)) {
      return false;
    }
    const domain = /header\.[id]=@?([^\s;]+)/.exec(text)?.[1];
    return domain !== undefined && insideDomain(domain.replace(/^.*@/, ""), sending);
  });
}

function dmarcPasses(authResults: string): boolean {
  return authResults
    .split(";")
    .some((clause) => /^dmarc=pass(\s|$)/.test(clause.trim().toLowerCase()));
}

function accepted(part: Part, zone: string): boolean {
  const sending = `mail.${zone.toLowerCase()}`;
  if (addressOf(part.headers.get("from")) !== `no-reply@${sending}`) {
    return false;
  }
  const auth = part.headers.get("authentication-results") ?? "";
  if (!dkimPassesFor(auth, sending)) {
    return false;
  }
  if (!dmarcPasses(auth)) {
    return false;
  }
  if ((part.headers.get("x-ses-spam-verdict") ?? "").toUpperCase() !== "PASS") {
    return false;
  }
  return (part.headers.get("x-ses-virus-verdict") ?? "").toUpperCase() === "PASS";
}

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
