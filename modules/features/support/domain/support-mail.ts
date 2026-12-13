// The two emails a sender gets about a support request: the receipt after it is saved ("received")
// and the notice after Community Hub support replies ("answered"). The input is the sender's own
// address, the reference and which of the two, and nothing else: no subject, message, category,
// name or operator ever reaches the mail (spec: receipt and answer email; architecture §12.3).
export type SupportMailKind = "received" | "answered";

export interface SupportReceiptMail {
  send(input: { to: string; reference: string; kind: SupportMailKind }): Promise<void>;
}

export class SupportReceiptMailUnavailable extends Error {
  constructor(message = "support_receipt_mail_unavailable") {
    super(message);
    this.name = "SupportReceiptMailUnavailable";
  }
}

// The default when no mail is configured, as `rejectingInvitationMail`: every send is refused.
export const rejectingSupportReceiptMail: SupportReceiptMail = {
  send() {
    return Promise.reject(new SupportReceiptMailUnavailable());
  },
};
