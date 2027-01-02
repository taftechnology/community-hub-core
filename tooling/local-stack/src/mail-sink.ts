import type { InvitationMail } from "@community-hub/access";
import { volunteerReminderText, type ServiceOverrides } from "@community-hub/api/local-seams";
import type { OtpMail, SecondFactorNotice, SecondFactorNoticeKind } from "@community-hub/identity";

export type MailRecord =
  | { kind: "otp"; to: string; code: string; at: Date }
  | {
      kind: "invitation";
      to: string;
      link: string;
      communitySlug: string;
      expiresAt: Date;
      at: Date;
    }
  | { kind: "notice"; to: string; noticeKind: SecondFactorNoticeKind; at: Date }
  | { kind: "form_notice"; to: string; formTitle: string; at: Date }
  | { kind: "form_confirmation"; to: string; communityName: string; at: Date };

// Kept apart from `records()`, whose kinds the proof tool's reader and printer know.
type ListRecord =
  | { kind: "list_email"; to: string; subject: string; unsubscribeUrl: string }
  | { kind: "newsletter_confirmation"; to: string; link: string | undefined }
  | { kind: "member_account"; to: string }
  | { kind: "giving_receipt"; to: string; subject: string; text: string }
  | { kind: "support_receipt"; to: string }
  | { kind: "record_reminder"; to: string; title: string }
  | { kind: "volunteer_reminder"; to: string; subject: string; text: string }
  | { kind: "membership_email"; to: string; subject: string; text: string };

export type MailKind = MailRecord["kind"] | ListRecord["kind"];

type Port<K extends keyof ServiceOverrides> = NonNullable<ServiceOverrides[K]>;

export type MailSink = {
  otp: OtpMail;
  invitations: InvitationMail;
  notices: SecondFactorNotice;
  /** The staff notice for a new enquiry (the forms module's port, shaped here without importing it). */
  formNotice: {
    sendNotice(input: {
      readonly to: string;
      readonly formTitle: string;
      readonly communityId: string;
    }): Promise<void>;
  };
  /** The confirmation to a form's submitter. */
  formConfirmation: {
    sendConfirmation(input: {
      readonly to: string;
      readonly communityName: string;
      readonly communityId: string;
    }): Promise<void>;
  };
  /** Broadcasts and announcements. */
  bulk: Port<"bulkMail">;
  newsletter: Port<"newsletterMail">;
  memberAccount: Port<"memberAccountMail">;
  givingReceipt: Port<"givingReceiptMail">;
  /** A yearly statement, kept with the giving receipts. */
  givingStatement: Port<"givingStatementMail">;
  supportReceipt: Port<"supportReceiptMail">;
  recordReminder: Port<"recordReminderMail">;
  volunteerReminder: Port<"volunteerReminderMail">;
  /** The welcome, renewal and expired emails. A receipt arrives as a giving receipt. */
  membership: Port<"membershipMail">;
  /**
   * A copy of the sign-in, invitation, notice and form mail captured, oldest first. The others are
   * read with the `newest...` methods below.
   */
  records(): MailRecord[];
  /** The newest list email sent to this address, with its unsubscribe link, or undefined. */
  newestListEmail(to: string): { subject: string; unsubscribeUrl: string } | undefined;
  /** The link in the newest newsletter confirmation sent to this address, or undefined. */
  newestNewsletterLink(to: string): string | undefined;
  /** The newest giving receipt sent to this address, or undefined. */
  newestGivingReceipt(to: string): { subject: string } | undefined;
  /** Every giving receipt sent to this address, oldest first, with its text. */
  givingReceipts(to: string): { subject: string; text: string }[];
  /** The newest record reminder sent to this address, or undefined. */
  newestRecordReminder(to: string): { title: string } | undefined;
  /** The newest volunteer reminder sent to this address, in SES's words, or undefined. */
  newestVolunteerReminder(to: string): { subject: string; text: string } | undefined;
  /** The newest membership email sent to this address, in the words SES gets, or undefined. */
  newestMembershipEmail(to: string): { subject: string; text: string } | undefined;
  /** How many emails of each kind have been sent. `clear` takes none off. */
  counts(): Partial<Record<MailKind, number>>;
  /** Every email sent since the sink was made. */
  total(): number;
  /** The newest sign-in code sent to this address, or undefined. */
  newestCode(to: string): string | undefined;
  /** The newest invitation link sent to this address, or undefined. */
  newestLink(to: string): string | undefined;
  /** The newest staff notice sent to this address, or undefined. */
  newestFormNotice(to: string): { formTitle: string } | undefined;
  /** The newest form confirmation sent to this address, or undefined. */
  newestFormConfirmation(to: string): { communityName: string } | undefined;
  clear(): void;
};

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The local rehearsal's outbox. It implements the API's mail ports and keeps
 * what was sent in memory, so the harness reads a code or a link from here
 * instead of an inbox. Nothing leaves the process.
 */
export function createMailSink(options: { now?: () => Date } = {}): MailSink {
  const now = options.now ?? (() => new Date());
  let items: MailRecord[] = [];
  let others: ListRecord[] = [];
  const sent: Partial<Record<MailKind, number>> = {};
  const count = (kind: MailKind) => {
    sent[kind] = (sent[kind] ?? 0) + 1;
  };
  const keep = (record: MailRecord) => {
    count(record.kind);
    items.push(record);
  };
  const keepOther = (record: ListRecord) => {
    count(record.kind);
    others.push(record);
    return Promise.resolve();
  };
  const newestOther = <T extends ListRecord["kind"]>(kind: T, to: string) =>
    [...others]
      .reverse()
      .find(
        (item): item is Extract<ListRecord, { kind: T }> => item.kind === kind && same(item.to, to),
      );

  const newest = <T extends MailRecord["kind"]>(kind: T, to: string) => {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item && item.kind === kind && same(item.to, to)) {
        return item as Extract<MailRecord, { kind: T }>;
      }
    }
    return undefined;
  };

  return {
    otp: {
      send(input) {
        keep({ kind: "otp", to: input.to, code: input.code, at: now() });
        return Promise.resolve();
      },
    },
    invitations: {
      send(input) {
        keep({
          kind: "invitation",
          to: input.to,
          link: input.link,
          communitySlug: input.communitySlug,
          expiresAt: input.expiresAt,
          at: now(),
        });
        return Promise.resolve();
      },
    },
    notices: {
      send(input) {
        keep({ kind: "notice", to: input.to, noticeKind: input.kind, at: now() });
        return Promise.resolve();
      },
    },
    formNotice: {
      sendNotice(input) {
        keep({ kind: "form_notice", to: input.to, formTitle: input.formTitle, at: now() });
        return Promise.resolve();
      },
    },
    formConfirmation: {
      sendConfirmation(input) {
        keep({
          kind: "form_confirmation",
          to: input.to,
          communityName: input.communityName,
          at: now(),
        });
        return Promise.resolve();
      },
    },
    bulk: {
      send(message) {
        return keepOther({
          kind: "list_email",
          to: message.to,
          subject: message.subject,
          unsubscribeUrl: message.unsubscribeUrl,
        }).then(() => "sent" as const);
      },
    },
    newsletter: {
      send(message) {
        // The confirmation's one link is in its text.
        const link = /https:\/\/\S+/.exec(message.text)?.[0];
        return keepOther({ kind: "newsletter_confirmation", to: message.to, link });
      },
    },
    memberAccount: {
      sendDeleted: (input) => keepOther({ kind: "member_account", to: input.to }),
      sendPasskeyAdded: (input) => keepOther({ kind: "member_account", to: input.to }),
      sendPasskeyReset: (input) => keepOther({ kind: "member_account", to: input.to }),
    },
    givingReceipt: {
      send: (input) =>
        keepOther({
          kind: "giving_receipt",
          to: input.to,
          subject: input.subject,
          text: input.text,
        }),
    },
    givingStatement: {
      send: async (input) => {
        await keepOther({
          kind: "giving_receipt",
          to: input.to,
          subject: input.subject,
          text: input.text,
        });
        return "sent";
      },
    },
    supportReceipt: {
      send: (input) => keepOther({ kind: "support_receipt", to: input.to }),
    },
    recordReminder: {
      send: (input) => keepOther({ kind: "record_reminder", to: input.to, title: input.title }),
    },
    volunteerReminder: {
      // No admin address: the sink is not told one, and the words are otherwise SES's.
      send: (input) =>
        keepOther({
          kind: "volunteer_reminder",
          to: input.to,
          ...volunteerReminderText(input.count, undefined),
        }),
    },
    membership: {
      send: (input) =>
        keepOther({
          kind: "membership_email",
          to: input.to,
          subject: input.subject,
          text: input.text,
        }),
    },
    records: () => items.map((item) => ({ ...item })),
    newestRecordReminder: (to) => {
      const found = newestOther("record_reminder", to);
      return found && { title: found.title };
    },
    newestVolunteerReminder: (to) => {
      const found = newestOther("volunteer_reminder", to);
      return found && { subject: found.subject, text: found.text };
    },
    newestMembershipEmail: (to) => {
      const found = newestOther("membership_email", to);
      return found && { subject: found.subject, text: found.text };
    },
    newestListEmail: (to) => {
      const found = newestOther("list_email", to);
      return found === undefined
        ? undefined
        : { subject: found.subject, unsubscribeUrl: found.unsubscribeUrl };
    },
    newestNewsletterLink: (to) => newestOther("newsletter_confirmation", to)?.link,
    newestGivingReceipt: (to) => {
      const found = newestOther("giving_receipt", to);
      return found === undefined ? undefined : { subject: found.subject };
    },
    givingReceipts: (to) =>
      others.flatMap((item) =>
        item.kind === "giving_receipt" && same(item.to, to)
          ? [{ subject: item.subject, text: item.text }]
          : [],
      ),
    counts: () => ({ ...sent }),
    total: () => Object.values(sent).reduce((sum, n) => sum + n, 0),
    newestCode: (to) => newest("otp", to)?.code,
    newestLink: (to) => newest("invitation", to)?.link,
    newestFormNotice: (to) => {
      const found = newest("form_notice", to);
      return found === undefined ? undefined : { formTitle: found.formTitle };
    },
    newestFormConfirmation: (to) => {
      const found = newest("form_confirmation", to);
      return found === undefined ? undefined : { communityName: found.communityName };
    },
    clear() {
      items = [];
      others = [];
    },
  };
}
