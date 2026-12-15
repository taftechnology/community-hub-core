import type { InvitationMail } from "@community-hub/access";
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
  /** A copy of everything captured, oldest first. */
  records(): MailRecord[];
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
 * The local rehearsal's outbox. It implements the three mail ports and keeps
 * what was sent in memory, so the harness reads a code or a link from here
 * instead of an inbox. Nothing leaves the process.
 */
export function createMailSink(options: { now?: () => Date } = {}): MailSink {
  const now = options.now ?? (() => new Date());
  let items: MailRecord[] = [];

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
        items.push({ kind: "otp", to: input.to, code: input.code, at: now() });
        return Promise.resolve();
      },
    },
    invitations: {
      send(input) {
        items.push({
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
        items.push({ kind: "notice", to: input.to, noticeKind: input.kind, at: now() });
        return Promise.resolve();
      },
    },
    formNotice: {
      sendNotice(input) {
        items.push({ kind: "form_notice", to: input.to, formTitle: input.formTitle, at: now() });
        return Promise.resolve();
      },
    },
    formConfirmation: {
      sendConfirmation(input) {
        items.push({
          kind: "form_confirmation",
          to: input.to,
          communityName: input.communityName,
          at: now(),
        });
        return Promise.resolve();
      },
    },
    records: () => items.map((item) => ({ ...item })),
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
    },
  };
}
