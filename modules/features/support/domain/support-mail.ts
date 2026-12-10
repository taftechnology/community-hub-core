// The receipt a sender gets after a support request is saved. The input is the sender's own
// address and the reference, and nothing else: no subject, message, category or name ever reaches
// the mail (spec: receipt email; architecture §12.3).
export interface SupportReceiptMail {
  send(input: { to: string; reference: string }): Promise<void>;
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
