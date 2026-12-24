// The port bulk email goes through, and the text of a broadcast. It takes plain values only, so
// nothing that sends a sign-in code can send to a list (ADR 0046).
export interface BulkMailMessage {
  // The recipient's address. One email has one recipient.
  to: string;
  // The sender's display name. The adapter encodes it.
  fromName: string;
  replyTo: string | null;
  subject: string;
  text: string;
  unsubscribeUrl: string;
}

// "refused": this email will never be taken. "throttled": it was not taken, and the fault is the
// account's or ours. "unsure": no clear answer, so it is never tried again. The last two pause the
// message.
export type BulkMailResult = "sent" | "refused" | "throttled" | "unsure";

export interface BulkMail {
  send(message: BulkMailMessage): Promise<BulkMailResult>;
}

export function broadcastText(input: {
  body: string;
  communityName: string;
  postalAddress: string | null;
  unsubscribeUrl: string;
}): string {
  const signature = [input.communityName, input.postalAddress].filter((line) => line !== null);
  return `${input.body}\n\n--\n${signature.join("\n")}\n\nUnsubscribe: ${input.unsubscribeUrl}\n`;
}

// Keeps part of the daily sending limit for everything that isn't a list (ADR 0047).
export interface SendBrake {
  // True while broadcasts, announcements and newsletter confirmations must wait.
  holds(): Promise<boolean>;
  // Called once for each email handed to SES by a broadcast, announcement or confirmation.
  sent(): void;
}

const SUBJECT_LINE_MAX = 150;

// "<community>: <title>" on one line, without control characters, cut between characters.
export function announcementSubject(communityName: string, title: string): string {
  const line = `${communityName}: ${title}`
    .replace(/[\s\u2028\u2029]+/gu, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();
  return [...line].slice(0, SUBJECT_LINE_MAX).join("").trimEnd();
}

// An item's finished text, then why the person got it.
export function announcementText(input: {
  text: string;
  communityName: string;
  postalAddress: string | null;
  unsubscribeUrl: string;
}): string {
  const why = `You received this because you are on ${input.communityName}'s email list.`;
  const closing = [why, input.postalAddress].filter((line) => line !== null);
  return `${input.text}\n\n--\n${closing.join("\n")}\n\nUnsubscribe: ${input.unsubscribeUrl}\n`;
}
