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
