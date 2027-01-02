import {
  isSinkInbox,
  POLL_MS,
  TIMEOUT_MS,
  type InboxDeps,
  type InboxSource,
} from "../../src/inbox.js";
import { accepted, decodeWords, parsePart, plainText } from "../../src/mail-message.js";

// Every email that reached the donor's address. The journey reads it after the gifts are in the
// ledger: core's receipts must be there, and nothing else (so no receipt from Stripe). Locally the
// mail sink only holds what core sent, so the absence of Stripe's own is proved on staging only.

export interface DonorMail {
  subject: string;
  text: string;
  /** Sent by the product and signed by its domain. */
  fromCore: boolean;
}

/** What the local mail sink must offer (tooling/local-stack's `MailSink`). */
export interface ReceiptSink {
  givingReceipts(to: string): readonly { subject: string; text: string }[];
}

async function fromBucket(deps: InboxDeps, recipient: string): Promise<DonorMail[]> {
  const found: DonorMail[] = [];
  for (const { key } of await deps.list()) {
    const part = parsePart(await deps.read(key));
    if (!(part.headers.get("to") ?? "").toLowerCase().includes(recipient.toLowerCase())) {
      continue;
    }
    found.push({
      subject: decodeWords((part.headers.get("subject") ?? "").replace(/\?=\s+=\?/g, "?==?")),
      text: plainText(part) ?? "",
      fromCore: accepted(part, deps.zone),
    });
  }
  return found;
}

/** Every email that has reached the address so far. */
export async function readMail(source: InboxSource, recipient: string): Promise<DonorMail[]> {
  if (!isSinkInbox(source)) {
    return fromBucket(source, recipient);
  }
  if (!("givingReceipts" in source.sink)) {
    throw new Error("the local mail sink does not keep a receipt's text");
  }
  const sink = source.sink as unknown as ReceiptSink;
  return sink.givingReceipts(recipient).map((mail) => ({ ...mail, fromCore: true }));
}

/** Waits until at least `count` emails have reached the address, and gives all of them. */
export async function donorMail(
  source: InboxSource,
  recipient: string,
  count: number,
): Promise<DonorMail[]> {
  const started = source.now();
  for (;;) {
    const found = await readMail(source, recipient);
    if (found.length >= count) {
      return found;
    }
    if (source.now() - started >= TIMEOUT_MS) {
      throw new Error(`giving: ${String(found.length)} of ${String(count)} receipts arrived`);
    }
    await source.sleep(POLL_MS);
  }
}
